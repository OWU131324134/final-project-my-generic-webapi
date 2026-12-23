const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
// API Key などの環境変数は .env.local から読み込む
require('dotenv').config({ path: '.env.local' });

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

// ゲームデータはこのプロセスのメモリー内だけに置き、一定時間後に破棄する。
const rooms = new Map();
const ROOM_TTL_MS = 3 * 60 * 60 * 1000;
const PLAYER_ONLINE_MS = 12 * 1000;
const DISCONNECT_GRACE_MS = 90 * 1000;
const LINE_DURATION_MS = 10 * 1000;
const SUPPORTED_GENRES = ['動物', '食べもの', '乗りもの', '海のいきもの', '自然や季節'];
const SUPPORTED_DIFFICULTIES = ['かんたん', 'ふつう', 'むずかしめ'];

app.post('/api/rooms', (req, res) => {
    const { name, turns, genre, difficulty } = req.body || {};
    if (!validName(name)) return res.status(400).json({ error: '名前を1〜16文字で入力してください。' });
    if (![1, 3, 5].includes(Number(turns))) return res.status(400).json({ error: 'ターン数は1・3・5から選んでください。' });
    if (!['おまかせ', ...SUPPORTED_GENRES].includes(genre)) return res.status(400).json({ error: 'ジャンルを選び直してください。' });
    if (!SUPPORTED_DIFFICULTIES.includes(difficulty)) return res.status(400).json({ error: '難易度を選び直してください。' });

    const code = makeRoomCode();
    const playerId = crypto.randomUUID();
    const now = Date.now();
    const room = {
        code,
        createdAt: now,
        updatedAt: now,
        settings: { turns: Number(turns), genre, difficulty },
        players: [{ id: playerId, name: cleanName(name), score: 0, lastSeen: now }],
        hostId: playerId,
        phase: 'lobby',
        roundIndex: -1,
        round: null,
        drawings: {},
        drawingVersion: 0,
        drawingVersions: {},
        votes: {},
        voteCounts: {},
        roundScores: {},
        roundWinnerIds: [],
        roundResults: [],
        usedTopics: []
    };
    rooms.set(code, room);
    res.status(201).json({ code, playerId });
});

app.post('/api/rooms/:code/join', (req, res) => {
    const room = getRoom(req.params.code);
    if (!room) return res.status(404).json({ error: '部屋が見つかりません。コードを確認してください。' });
    if (room.phase !== 'lobby') return res.status(409).json({ error: 'この部屋のゲームはすでに始まっています。' });
    if (room.players.length >= 4) return res.status(409).json({ error: 'この部屋は満員です（最大4人）。' });
    const { name } = req.body || {};
    if (!validName(name)) return res.status(400).json({ error: '名前を1〜16文字で入力してください。' });
    const playerId = crypto.randomUUID();
    const now = Date.now();
    room.players.push({ id: playerId, name: cleanName(name), score: 0, lastSeen: now });
    room.updatedAt = now;
    res.status(201).json({ code: room.code, playerId });
});

app.get('/api/rooms/:code', (req, res) => {
    const room = getRoom(req.params.code);
    const player = requireRoomPlayer(room, req.query.playerId, res);
    if (!player) return;
    const now = Date.now();
    player.lastSeen = now;
    room.updatedAt = now;
    pruneDisconnectedPlayers(room, now, player.id);
    updateHost(room, now);
    advanceRoom(room, now);
    res.json(publicRoomState(room, player.id, now, req.query.drawingVersion, req.query.artVersion, req.query.historyVersion));
});

app.post('/api/rooms/:code/:action', (req, res) => {
    const room = getRoom(req.params.code);
    const player = requireRoomPlayer(room, req.body?.playerId, res);
    if (!player) return;
    const now = Date.now();
    player.lastSeen = now;
    room.updatedAt = now;
    pruneDisconnectedPlayers(room, now, player.id);
    updateHost(room, now);
    advanceRoom(room, now);

    switch (req.params.action) {
        case 'start': {
            if (player.id !== room.hostId) return res.status(403).json({ error: 'ゲームを始められるのは主催者です。' });
            if (room.phase !== 'lobby') return res.status(409).json({ error: 'ゲームはすでに始まっています。' });
            room.roundIndex = 0;
            room.phase = 'generating';
            room.usedTopics = [];
            return res.json({ ok: true });
        }
        case 'round': {
            if (player.id !== room.hostId) return res.status(403).json({ error: '絵描き歌を登録できるのは主催者です。' });
            if (room.phase !== 'generating') return res.status(409).json({ error: '現在は新しいお題を受け付けていません。' });
            const game = req.body.game;
            const error = validateRoundData(game);
            if (error) return res.status(400).json({ error });
            room.round = {
                topic: game.topic.trim().slice(0, 80),
                answer_note: String(game.answer_note || '').slice(0, 300),
                song: game.song.map(step => ({ line: step.line.trim().slice(0, 200) })),
                shapes: game.shapes
            };
            room.usedTopics.push(room.round.topic);
            room.drawings = Object.fromEntries(room.players.map(person => [person.id, []]));
            room.drawingVersions = Object.fromEntries(room.players.map(person => [person.id, ++room.drawingVersion]));
            room.votes = {};
            room.voteCounts = {};
            room.roundScores = {};
            room.roundWinnerIds = [];
            room.roundStartedAt = now;
            room.lineIndex = 0;
            room.lineEndsAt = now + LINE_DURATION_MS;
            room.phase = 'drawing';
            return res.json({ ok: true });
        }
        case 'drawing': {
            if (room.phase !== 'drawing') return res.status(409).json({ error: 'いまはお絵描きの時間ではありません。' });
            if (!Array.isArray(req.body.strokes) || req.body.strokes.length > 500) return res.status(400).json({ error: '作品データの形式が正しくありません。' });
            const strokes = sanitizeStrokes(req.body.strokes);
            if (!strokes) return res.status(400).json({ error: '作品データの形式が正しくありません。' });
            room.drawings[player.id] = strokes;
            room.drawingVersions[player.id] = ++room.drawingVersion;
            return res.json({ ok: true });
        }
        case 'vote': {
            if (room.phase !== 'voting' || room.players.length < 3) return res.status(409).json({ error: 'いまは投票できません。' });
            if (room.votes[player.id]) return res.status(409).json({ error: '投票は変更できません。' });
            const target = room.players.find(person => person.id === req.body.targetId);
            if (!target || target.id === player.id) return res.status(400).json({ error: '自分以外の作品を選んでください。' });
            room.votes[player.id] = target.id;
            resolveVotes(room);
            return res.json({ ok: true });
        }
        case 'decision': {
            if (room.phase !== 'voting' || room.players.length !== 2) return res.status(409).json({ error: 'いまは話し合いの結果を登録できません。' });
            if (player.id !== room.hostId) return res.status(403).json({ error: '話し合いの結果を登録できるのは主催者です。' });
            const winners = req.body.winnerIds;
            if (!Array.isArray(winners) || ![1, 2].includes(winners.length) || winners.some(id => !room.players.some(person => person.id === id)) || new Set(winners).size !== winners.length) {
                return res.status(400).json({ error: '得点する作品を選んでください。' });
            }
            room.roundWinnerIds = winners;
            room.roundScores = Object.fromEntries(room.players.map(person => [person.id, winners.includes(person.id) ? 1 : 0]));
            room.players.forEach(person => { person.score += room.roundScores[person.id]; });
            room.phase = 'turnResult';
            recordRoundResult(room);
            return res.json({ ok: true });
        }
        case 'next': {
            if (player.id !== room.hostId) return res.status(403).json({ error: '次のターンへ進められるのは主催者です。' });
            if (room.phase !== 'turnResult') return res.status(409).json({ error: 'このターンの結果が確定していません。' });
            if (room.roundIndex + 1 >= room.settings.turns) {
                room.phase = 'finished';
                room.championIds = room.players.length === 1 ? [] : highestScoringPlayers(room);
            } else {
                room.roundIndex += 1;
                room.round = null;
                room.drawings = {};
                room.votes = {};
                room.voteCounts = {};
                room.roundScores = {};
                room.roundWinnerIds = [];
                room.phase = 'generating';
            }
            return res.json({ ok: true });
        }
        case 'leave': {
            if (room.phase === 'finished') {
                if (player.id === room.hostId) rooms.delete(room.code);
                return res.json({ ok: true });
            }
            removeRoomPlayer(room, player.id, now);
            if (!room.players.length) rooms.delete(room.code);
            return res.json({ ok: true });
        }
        default:
            return res.status(404).json({ error: '操作が見つかりません。' });
    }
});

function validName(name) {
    return typeof name === 'string' && cleanName(name).length >= 1 && cleanName(name).length <= 16;
}

function cleanName(name) {
    return String(name || '').trim().replace(/[<>]/g, '');
}

function makeRoomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do {
        code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(0, alphabet.length)]).join('');
    } while (rooms.has(code));
    return code;
}

function getRoom(rawCode) {
    const now = Date.now();
    for (const [code, room] of rooms) {
        if (now - room.updatedAt > ROOM_TTL_MS) rooms.delete(code);
    }
    return rooms.get(String(rawCode || '').toUpperCase());
}

function requireRoomPlayer(room, playerId, res) {
    if (!room) {
        res.status(404).json({ error: '部屋が見つかりません。時間がたって破棄された可能性があります。' });
        return null;
    }
    const player = room.players.find(person => person.id === playerId);
    if (!player) {
        res.status(403).json({ error: 'この部屋の参加情報が見つかりません。コードを確認して参加し直してください。' });
        return null;
    }
    return player;
}

function updateHost(room, now) {
    const host = room.players.find(player => player.id === room.hostId);
    if (host && now - host.lastSeen <= PLAYER_ONLINE_MS) return;
    const replacement = room.players
        .filter(player => now - player.lastSeen <= PLAYER_ONLINE_MS)
        .sort((a, b) => a.lastSeen - b.lastSeen)[0];
    if (replacement) room.hostId = replacement.id;
}

function pruneDisconnectedPlayers(room, now, activePlayerId) {
    const previousCount = room.players.length;
    const activeIds = new Set(room.players
        .filter(player => player.id === activePlayerId || now - player.lastSeen <= DISCONNECT_GRACE_MS)
        .map(player => player.id));
    if (activeIds.size === previousCount) return;
    room.players = room.players.filter(player => activeIds.has(player.id));
    Object.keys(room.drawings).forEach(id => { if (!activeIds.has(id)) delete room.drawings[id]; });
    Object.keys(room.drawingVersions).forEach(id => { if (!activeIds.has(id)) delete room.drawingVersions[id]; });
    Object.keys(room.votes).forEach(voterId => {
        if (!activeIds.has(voterId) || !activeIds.has(room.votes[voterId])) delete room.votes[voterId];
    });
    if (!activeIds.has(room.hostId)) room.hostId = room.players[0]?.id;
    settleAfterPlayerChange(room);
    room.updatedAt = now;
}

function removeRoomPlayer(room, playerId, now) {
    room.players = room.players.filter(player => player.id !== playerId);
    delete room.drawings[playerId];
    delete room.drawingVersions[playerId];
    delete room.votes[playerId];
    Object.keys(room.votes).forEach(voterId => { if (room.votes[voterId] === playerId) delete room.votes[voterId]; });
    if (room.hostId === playerId) room.hostId = room.players[0]?.id;
    settleAfterPlayerChange(room);
    room.updatedAt = now;
}

function settleAfterPlayerChange(room) {
    if (room.phase !== 'voting') return;
    if (room.players.length === 1) {
        room.votes = {};
        room.voteCounts = { [room.players[0].id]: 0 };
        room.roundScores = { [room.players[0].id]: 0 };
        room.roundWinnerIds = [];
        room.phase = 'turnResult';
        recordRoundResult(room);
    } else if (room.players.length === 2) {
        room.votes = {};
        room.voteCounts = Object.fromEntries(room.players.map(player => [player.id, 0]));
    } else if (room.players.length >= 3) {
        resolveVotes(room);
    }
}

function resolveVotes(room) {
    if (room.phase !== 'voting' || room.players.length < 3 || Object.keys(room.votes).length !== room.players.length) return;
    room.voteCounts = Object.fromEntries(room.players.map(player => [player.id, 0]));
    Object.values(room.votes).forEach(id => { if (room.voteCounts[id] !== undefined) room.voteCounts[id] += 1; });
    room.roundScores = { ...room.voteCounts };
    room.players.forEach(player => { player.score += room.roundScores[player.id]; });
    const highScore = Math.max(...Object.values(room.roundScores));
    room.roundWinnerIds = room.players.filter(player => room.roundScores[player.id] === highScore).map(player => player.id);
    room.phase = 'turnResult';
    recordRoundResult(room);
}

function advanceRoom(room, now) {
    if (room.phase !== 'drawing' || now < room.lineEndsAt) return;
    while (room.phase === 'drawing' && now >= room.lineEndsAt) {
        if (room.lineIndex < room.round.song.length - 1) {
            room.lineIndex += 1;
            room.lineEndsAt += LINE_DURATION_MS;
        } else {
            room.votes = {};
            room.voteCounts = Object.fromEntries(room.players.map(player => [player.id, 0]));
            if (room.players.length === 1) {
                room.roundScores = { [room.players[0].id]: 0 };
                room.roundWinnerIds = [];
                room.phase = 'turnResult';
                recordRoundResult(room);
            } else {
                room.phase = 'voting';
            }
        }
    }
}

function validateRoundData(game) {
    if (!game || typeof game !== 'object' || typeof game.topic !== 'string' || !game.topic.trim()) return 'お題データが正しくありません。';
    if (!Array.isArray(game.song) || game.song.length < 5 || game.song.length > 7 || game.song.some(step => !step || typeof step.line !== 'string' || !step.line.trim())) return '絵描き歌は5〜7行で入力してください。';
    if (!Array.isArray(game.shapes) || game.shapes.length < 1 || game.shapes.length > 40 || game.shapes.some(shape => !validShape(shape))) return 'お手本の図形データが正しくありません。';
    return '';
}

function validShape(shape) {
    if (!shape || !['circle', 'ellipse', 'line', 'triangle', 'rect'].includes(shape.type)) return false;
    if (!/^#[0-9a-f]{6}$/i.test(shape.fill) || !/^#[0-9a-f]{6}$/i.test(shape.stroke)) return false;
    if (!Number.isFinite(Number(shape.lineWidth)) || Number(shape.lineWidth) < 1 || Number(shape.lineWidth) > 30) return false;
    const fields = { circle: ['x', 'y', 'r'], ellipse: ['x', 'y', 'rx', 'ry'], line: ['x1', 'y1', 'x2', 'y2'], triangle: ['x1', 'y1', 'x2', 'y2', 'x3', 'y3'], rect: ['x', 'y', 'w', 'h'] };
    return fields[shape.type].every(field => Number.isFinite(Number(shape[field])) && Math.abs(Number(shape[field])) <= 2000);
}

function sanitizeStrokes(input) {
    let totalPoints = 0;
    const clean = [];
    for (const stroke of input) {
        if (!stroke || !['pen', 'eraser'].includes(stroke.tool) || !/^#[0-9a-f]{6}$/i.test(stroke.color) || !Number.isFinite(Number(stroke.size))) return null;
        if (!Array.isArray(stroke.points) || stroke.points.length < 1 || stroke.points.length > 12000) return null;
        totalPoints += stroke.points.length;
        if (totalPoints > 20000) return null;
        const points = [];
        for (const point of stroke.points) {
            if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return null;
            points.push({ x: Math.max(0, Math.min(800, Number(point.x))), y: Math.max(0, Math.min(600, Number(point.y))) });
        }
        clean.push({ tool: stroke.tool, color: stroke.color, size: Math.max(1, Math.min(48, Number(stroke.size))), points });
    }
    return clean;
}

function recordRoundResult(room) {
    if (!room.round || room.roundResults.some(result => result.turn === room.roundIndex + 1)) return;
    room.roundResults.push({
        turn: room.roundIndex + 1,
        playerCount: room.players.length,
        playerNames: Object.fromEntries(room.players.map(player => [player.id, player.name])),
        topic: room.round.topic,
        answer_note: room.round.answer_note,
        shapes: room.round.shapes,
        drawings: JSON.parse(JSON.stringify(room.drawings)),
        voteCounts: { ...room.voteCounts },
        roundScores: { ...room.roundScores },
        winnerIds: [...room.roundWinnerIds]
    });
}

function highestScoringPlayers(room) {
    const highScore = Math.max(...room.players.map(player => player.score));
    return room.players.filter(player => player.score === highScore).map(player => player.id);
}

function publicRoomState(room, playerId, now, requestedDrawingVersion, requestedArtVersion, requestedHistoryVersion) {
    const reveal = !['lobby', 'generating', 'drawing'].includes(room.phase);
    const round = room.round ? {
        song: room.round.song,
        ...(reveal ? { topic: room.round.topic, answer_note: room.round.answer_note, shapes: room.round.shapes } : {})
    } : null;
    return {
        code: room.code,
        phase: room.phase,
        settings: room.settings,
        players: room.players.map(player => ({ id: player.id, name: player.name, score: player.score, online: now - player.lastSeen <= PLAYER_ONLINE_MS })),
        hostId: room.hostId,
        roundIndex: room.roundIndex,
        round,
        lineIndex: room.lineIndex,
        lineEndsAt: room.lineEndsAt,
        ownDrawingVersion: room.drawingVersions[playerId] || 0,
        ...(String(requestedDrawingVersion) === String(room.drawingVersions[playerId] || 0) ? {} : { ownDrawing: room.drawings[playerId] || [] }),
        artVersion: room.drawingVersion,
        drawings: reveal && String(requestedArtVersion) !== String(room.drawingVersion) ? room.drawings : {},
        votes: reveal ? room.votes : {},
        voteCounts: reveal ? room.voteCounts : {},
        roundScores: reveal ? room.roundScores : {},
        roundWinnerIds: reveal ? room.roundWinnerIds : [],
        roundResults: room.phase === 'finished' && String(requestedHistoryVersion) !== String(room.roundResults.length) ? room.roundResults : [],
        historyVersion: room.roundResults.length,
        championIds: room.championIds || [],
        usedTopics: room.phase === 'generating' && room.hostId === playerId ? [...room.usedTopics] : [],
        serverNow: now
    };
}

// ===== 設定 =====
// 利用するLLMプロバイダを選択します（'openai' または 'gemini'）
const PROVIDER = 'openai';

// プロバイダごとに利用するモデル
const MODELS = {
    openai: 'gpt-6-luna',        // OpenAI（デフォルト）
    gemini: 'gemini-4-hydrogen', // Google Gemini
};
const MODEL = MODELS[PROVIDER];

let promptTemplate;
try {
    promptTemplate = fs.readFileSync('drawsong-prompt.md', 'utf8');
} catch (error) {
    console.error('Error reading drawsong-prompt.md:', error);
    process.exit(1);
}

const OPENAI_API_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

app.post('/api/', async (req, res) => {
    try {
        const configuredKey = PROVIDER === 'openai' ? process.env.OPENAI_API_KEY : process.env.GEMINI_API_KEY;
        if (!configuredKey) {
            const keyName = PROVIDER === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY';
            return res.status(503).json({ error: `サーバーに${keyName}が設定されていません。.env.localにAPIキーを設定してからサーバーを再起動してください。` });
        }
        const { title = 'AI 絵描き歌', ...variables } = req.body;
        if (!['動物', '食べもの', '乗りもの', '海のいきもの', '自然や季節'].includes(variables.genre)) {
            return res.status(400).json({ error: 'genre must be a supported drawing category' });
        }
        if (!['かんたん', 'ふつう', 'むずかしめ'].includes(variables.difficulty)) {
            return res.status(400).json({ error: 'difficulty must be かんたん, ふつう, or むずかしめ' });
        }
        if (variables.avoidTopics !== undefined && (typeof variables.avoidTopics !== 'string' || variables.avoidTopics.length > 1000)) {
            return res.status(400).json({ error: 'avoidTopics must be a string under 1000 characters' });
        }
        if (variables.variationSeed !== undefined && (typeof variables.variationSeed !== 'string' || variables.variationSeed.length > 40)) {
            return res.status(400).json({ error: 'variationSeed must be a string under 40 characters' });
        }

        const finalPrompt = fillTemplate(promptTemplate, variables);

        let result;
        if (PROVIDER === 'openai') {
            result = await callOpenAI(finalPrompt, 8000);
        } else if (PROVIDER === 'gemini') {
            result = await callGemini(finalPrompt);
        } else {
            return res.status(400).json({ error: 'Invalid provider configuration' });
        }

        res.json({
            title: title,
            data: result,
        });

    } catch (error) {
        // 詳細はサーバーログにのみ出力し、クライアントには汎用メッセージを返す
        console.error('API Error:', error);
        res.status(503).json({ error: describeGenerationError(error) });
    }
});

function describeGenerationError(error) {
    if (error.status === 401 || error.status === 403) {
        return 'AI APIキーが無効か、このAPIキーでは利用できません。.env.localのキーを確認してください。';
    }
    if (error.status === 404) {
        return '設定されたAIモデルが見つからないか、このアカウントでは利用できません。サーバーのモデル設定を確認してください。';
    }
    if (error.status === 429) {
        return 'AI APIの利用上限に達したか、リクエストが集中しています。APIの利用状況を確認してから再試行してください。';
    }
    if (error.status === 400) {
        return 'AI APIがリクエストを受け付けませんでした。サーバーのモデル/API設定を確認してください。';
    }
    if (error.status >= 500) {
        return 'AIサービスで一時的なエラーが発生しました。少し待ってから再試行してください。';
    }
    if (error instanceof TypeError && /fetch|network/i.test(error.message)) {
        return 'AIサービスに接続できません。サーバーのネットワーク設定を確認してください。';
    }
    if (/parse LLM response|No array found|empty response|truncated/i.test(error.message || '')) {
        return 'AIの応答を読み取れませんでした。もう一度お試しください。';
    }
    return '絵描き歌を生成できませんでした。サーバーログに原因を記録しました。';
}

// プロンプト内の ${key} を variables の値で置換する
function fillTemplate(template, variables) {
    return template.replace(/\$\{(\w+)\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(variables, key)
            ? String(variables[key])
            : match; // 対応する値がなければそのまま残す
    });
}

async function callOpenAI(prompt, maxCompletionTokens = 2000) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
        throw new Error('OPENAI_API_KEY environment variable is not set');
    }

    const response = await fetch(OPENAI_API_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: MODEL,
            messages: [
                { role: 'system', content: prompt }
            ],
            max_completion_tokens: maxCompletionTokens,
            response_format: { type: "json_object" }
        })
    });

    if (!response.ok) {
        const details = await response.json().catch(() => ({}));
        const error = new Error(details.error?.message || 'OpenAI API error');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    const choice = data.choices?.[0];
    if (!choice) {
        throw new Error('OpenAI response did not contain a completion choice');
    }
    if (choice.finish_reason === 'length') {
        throw new Error(`OpenAI response was truncated at ${maxCompletionTokens} completion tokens`);
    }

    const responseText = choice.message?.content;
    if (!responseText) {
        throw new Error(`OpenAI returned an empty response (finish_reason: ${choice.finish_reason || 'unknown'})`);
    }
    return extractArray(responseText);
}

async function callGemini(prompt) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY environment variable is not set');
    }

    const response = await fetch(`${GEMINI_API_BASE_URL}${MODEL}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                // 思考型モデルでは思考トークンもこの上限に含まれるため、余裕を持たせる
                maxOutputTokens: 8192,
                response_mime_type: "application/json",
                // クイズ生成に深い思考は不要。HIGH（既定）だと思考で上限に達し JSON が途中で切れることがある
                thinkingConfig: { thinkingLevel: "LOW" }
            }
        })
    });

    if (!response.ok) {
        const details = await response.json().catch(() => ({}));
        const error = new Error(details.error?.message || 'Gemini API error');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    const responseText = data.candidates[0].content.parts[0].text;
    return extractArray(responseText);
}

// LLM が返した JSON 文字列をパースし、最初に見つかった配列を取り出す
function extractArray(responseText) {
    let parsedData;
    try {
        parsedData = JSON.parse(responseText);
    } catch (parseError) {
        throw new Error('Failed to parse LLM response: ' + parseError.message);
    }

    const arrayData = Object.values(parsedData).find(Array.isArray);
    if (!arrayData) {
        throw new Error('No array found in the LLM response object.');
    }
    return arrayData;
}

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Config: ${PROVIDER} - ${MODEL}`);
    const apiKeyName = PROVIDER === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY';
    if (!process.env[apiKeyName]) console.warn(`Warning: ${apiKeyName} is not set; AI generation will not work until it is configured.`);
});
