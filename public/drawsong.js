(() => {
    const BASE_WIDTH = 800;
    const BASE_HEIGHT = 600;
    const ROOM_KEY = 'oekakiActiveRoom';
    const PLAYER_KEY = 'oekakiActivePlayer';
    const GENRES = ['動物', '食べもの', '乗りもの', '海のいきもの', '自然や季節'];
    const form = document.getElementById('createForm');
    const joinForm = document.getElementById('joinForm');
    const notice = document.getElementById('notice');
    const setupCard = document.getElementById('setupCard');
    const roomArea = document.getElementById('roomArea');
    const playArea = document.getElementById('playArea');
    const answerArea = document.getElementById('answerArea');
    const drawingCanvas = document.getElementById('drawingCanvas');
    const drawingContext = drawingCanvas.getContext('2d');
    const strokes = [];
    let roomCode = '';
    let playerId = '';
    let roomState = null;
    let songIndex = 0;
    let currentStroke = null;
    let activeTool = 'pen';
    let ownDrawingVersion = null;
    let appliedDrawingVersion = null;
    let cachedOwnDrawing = [];
    let artVersion = null;
    let historyVersion = null;
    let cachedPublicDrawings = {};
    let cachedRoundResults = [];
    let serverClockOffset = 0;
    let timerEnd = 0;
    let pollTimer = null;
    let timerLoop = null;
    let polling = false;
    let generationPromise = null;
    let generationRetryAt = 0;
    let lastRenderedSignature = '';

    form.addEventListener('submit', createRoom);
    joinForm.addEventListener('submit', joinRoom);
    document.getElementById('startGame').addEventListener('click', startGame);
    document.getElementById('copyCode').addEventListener('click', copyRoomCode);
    document.getElementById('leaveRoom').addEventListener('click', leaveGame);
    document.getElementById('quitDrawing').addEventListener('click', leaveGame);
    document.getElementById('quitAnswer').addEventListener('click', leaveGame);
    document.getElementById('advanceTurn').addEventListener('click', advanceTurn);
    document.getElementById('leaveGame').addEventListener('click', leaveGame);
    document.getElementById('undoButton').addEventListener('click', undoStroke);
    document.getElementById('clearButton').addEventListener('click', clearDrawing);
    document.getElementById('penTool').addEventListener('click', () => setTool('pen'));
    document.getElementById('eraserTool').addEventListener('click', () => setTool('eraser'));
    document.getElementById('brushColor').addEventListener('input', () => {
        document.querySelectorAll('.color-swatch').forEach(swatch => swatch.classList.remove('selected'));
    });
    document.querySelectorAll('.color-swatch').forEach(swatch => {
        swatch.addEventListener('click', () => {
            document.getElementById('brushColor').value = swatch.dataset.color;
            document.querySelectorAll('.color-swatch').forEach(option => option.classList.toggle('selected', option === swatch));
        });
    });
    document.getElementById('brushSize').addEventListener('input', event => {
        document.getElementById('brushSizeValue').textContent = event.target.value;
    });
    drawingCanvas.addEventListener('pointerdown', startStroke);
    drawingCanvas.addEventListener('pointermove', continueStroke);
    drawingCanvas.addEventListener('pointerup', finishStroke);
    drawingCanvas.addEventListener('pointercancel', finishStroke);
    drawingCanvas.addEventListener('lostpointercapture', finishStroke);

    const savedCode = sessionStorage.getItem(ROOM_KEY);
    const savedPlayer = sessionStorage.getItem(PLAYER_KEY);
    if (savedCode && savedPlayer) {
        roomCode = savedCode;
        playerId = savedPlayer;
        pollRoom();
    }
    timerLoop = window.setInterval(updateTimerDisplay, 100);

    async function createRoom(event) {
        event.preventDefault();
        setButtonLoading('createButton', true, '準備しています…');
        try {
            const values = Object.fromEntries(new FormData(form));
            const result = await api('/api/rooms', 'POST', {
                name: values.name,
                turns: Number(values.turns),
                genre: values.genre,
                difficulty: values.difficulty
            });
            enterRoom(result);
        } catch (error) {
            showNotice(error.message, true);
        } finally {
            setButtonLoading('createButton', false, '部屋をつくる');
        }
    }

    async function joinRoom(event) {
        event.preventDefault();
        setButtonLoading('joinButton', true, '参加しています…');
        try {
            const values = Object.fromEntries(new FormData(joinForm));
            const result = await api(`/api/rooms/${encodeURIComponent(values.code.trim().toUpperCase())}/join`, 'POST', { name: values.name });
            enterRoom(result);
        } catch (error) {
            showNotice(error.message, true);
        } finally {
            setButtonLoading('joinButton', false, '部屋に参加');
        }
    }

    function enterRoom(result) {
        roomCode = result.code;
        playerId = result.playerId;
        sessionStorage.setItem(ROOM_KEY, roomCode);
        sessionStorage.setItem(PLAYER_KEY, playerId);
        roomState = null;
        ownDrawingVersion = null;
        appliedDrawingVersion = null;
        cachedOwnDrawing = [];
        artVersion = null;
        historyVersion = null;
        cachedPublicDrawings = {};
        cachedRoundResults = [];
        lastRenderedSignature = '';
        notice.hidden = true;
        pollRoom();
    }

    async function startGame() {
        if (!roomState || roomState.hostId !== playerId) return;
        try {
            await roomAction('start', {});
            await pollRoom();
        } catch (error) {
            showNotice(error.message, true);
        }
    }

    async function advanceTurn() {
        if (!roomState || roomState.hostId !== playerId) return;
        try {
            await roomAction('next', {});
            await pollRoom();
        } catch (error) {
            showNotice(error.message, true);
        }
    }

    async function copyRoomCode() {
        try {
            await navigator.clipboard.writeText(roomCode);
            document.getElementById('copyCode').textContent = 'コピーしました';
            window.setTimeout(() => { document.getElementById('copyCode').textContent = 'コピー'; }, 1500);
        } catch (error) {
            showNotice(`部屋コード「${roomCode}」を共有してください。`, false);
        }
    }

    async function leaveGame() {
        try { await roomAction('leave', {}); } catch (error) { /* The game may already have expired. */ }
        sessionStorage.removeItem(ROOM_KEY);
        sessionStorage.removeItem(PLAYER_KEY);
        window.location.reload();
    }

    async function pollRoom() {
        if (!roomCode || !playerId || polling) return;
        polling = true;
        try {
            const query = new URLSearchParams({ playerId });
            if (ownDrawingVersion !== null) query.set('drawingVersion', String(ownDrawingVersion));
            if (artVersion !== null) query.set('artVersion', String(artVersion));
            if (historyVersion !== null) query.set('historyVersion', String(historyVersion));
            const state = await api(`/api/rooms/${encodeURIComponent(roomCode)}?${query.toString()}`);
            if (Object.prototype.hasOwnProperty.call(state, 'ownDrawing')) cachedOwnDrawing = state.ownDrawing;
            ownDrawingVersion = state.ownDrawingVersion;
            state.ownDrawing = cachedOwnDrawing;
            if (state.phase === 'drawing') {
                artVersion = null;
                cachedPublicDrawings = {};
            } else if (['voting', 'turnResult', 'finished'].includes(state.phase)) {
                if (Object.keys(state.drawings || {}).length) cachedPublicDrawings = state.drawings;
                artVersion = state.artVersion;
                state.drawings = cachedPublicDrawings;
            }
            if (state.phase === 'finished') {
                if (state.roundResults?.length) cachedRoundResults = state.roundResults;
                historyVersion = state.historyVersion;
                state.roundResults = cachedRoundResults;
            }
            roomState = state;
            serverClockOffset = state.serverNow - Date.now();
            renderState(state);
            if (state.phase === 'generating' && state.hostId === playerId) ensureRound(state);
            if (state.phase !== 'generating') notice.hidden = true;
        } catch (error) {
            if (error.status === 404 || error.status === 403) {
                sessionStorage.removeItem(ROOM_KEY);
                sessionStorage.removeItem(PLAYER_KEY);
                showNotice(error.message || '部屋が見つからないか、参加情報が無効です。', true);
                roomCode = '';
                playerId = '';
                setupCard.hidden = false;
                roomArea.hidden = true;
                playArea.hidden = true;
                answerArea.hidden = true;
            } else if (!notice.hidden) {
                showNotice(error.message, true);
            }
        } finally {
            polling = false;
            if (roomCode) {
                window.clearTimeout(pollTimer);
                pollTimer = window.setTimeout(pollRoom, 900);
            }
        }
    }

    async function ensureRound(state) {
        if (Date.now() < generationRetryAt) return;
        if (generationPromise) return generationPromise;
        generationPromise = (async () => {
            showNotice(`第${state.roundIndex + 1}ターンのお題と絵描き歌をつくっています…`, false);
            try {
                const genre = state.settings.genre === 'おまかせ'
                    ? GENRES[Math.floor(Math.random() * GENRES.length)]
                    : state.settings.genre;
                const game = await requestGame({
                    title: 'AI 絵描き歌',
                    genre,
                    difficulty: state.settings.difficulty,
                    avoidTopics: (state.usedTopics || []).join('、') || 'まだありません',
                    variationSeed: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
                });
                validateGameData(game);
                await roomAction('round', { game });
                await pollRoom();
            } catch (error) {
                const setupProblem = /API_KEY|APIキー|モデル設定/.test(error.message || '');
                generationRetryAt = Date.now() + (setupProblem ? 60000 : 5000);
                const recovery = setupProblem ? '設定を直したあと、主催者がページを再読み込みしてください。' : '少し待ってから自動で再試行します。';
                showNotice(`${error.message || '絵描き歌を準備できませんでした。'} ${recovery}`, true);
            } finally {
                generationPromise = null;
            }
        })();
        return generationPromise;
    }

    async function requestGame(requestData) {
        const response = await fetch('/api/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestData)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '絵描き歌をつくれませんでした。');
        return data.data?.[0];
    }

    function validateGameData(game) {
        if (!game || typeof game.topic !== 'string' || !game.topic.trim()) throw new Error('お題のデータが見つかりません。');
        if (!Array.isArray(game.song) || game.song.length < 5 || game.song.length > 7 || game.song.some(step => !step || typeof step.line !== 'string')) {
            throw new Error('絵描き歌は5〜7行で作成する必要があります。もう一度お試しください。');
        }
        if (!Array.isArray(game.shapes) || game.shapes.length < 1 || game.shapes.length > 40 || game.shapes.some(shape => !isValidShape(shape))) {
            throw new Error('お手本の図形データが正しくありません。');
        }
    }

    function isValidShape(shape) {
        if (!shape || !['circle', 'ellipse', 'line', 'triangle', 'rect'].includes(shape.type)) return false;
        if (!/^#[0-9a-f]{6}$/i.test(shape.fill) || !/^#[0-9a-f]{6}$/i.test(shape.stroke)) return false;
        if (!Number.isFinite(Number(shape.lineWidth)) || Number(shape.lineWidth) < 1 || Number(shape.lineWidth) > 30) return false;
        const fields = { circle: ['x', 'y', 'r'], ellipse: ['x', 'y', 'rx', 'ry'], line: ['x1', 'y1', 'x2', 'y2'], triangle: ['x1', 'y1', 'x2', 'y2', 'x3', 'y3'], rect: ['x', 'y', 'w', 'h'] };
        return fields[shape.type].every(field => Number.isFinite(Number(shape[field])));
    }

    async function roomAction(action, payload) {
        return api(`/api/rooms/${encodeURIComponent(roomCode)}/${action}`, 'POST', { ...payload, playerId });
    }

    async function api(path, method = 'GET', payload) {
        const response = await fetch(path, {
            method,
            headers: payload ? { 'Content-Type': 'application/json' } : undefined,
            body: payload ? JSON.stringify(payload) : undefined
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error || '通信に失敗しました。少し待ってからもう一度お試しください。');
            error.status = response.status;
            throw error;
        }
        return data;
    }

    function renderState(state) {
        const me = state.players.find(player => player.id === playerId);
        if (!me) return;
        setupCard.hidden = true;
        const ownDrawing = state.ownDrawing || [];
        const drawingSignature = String(state.ownDrawingVersion);
        const signature = [state.phase, state.roundIndex, state.lineIndex, state.hostId,
            state.players.map(player => `${player.id}:${player.online}:${player.score}`).join(','),
            JSON.stringify(state.voteCounts || {}), JSON.stringify(state.votes || {}), drawingSignature].join('|');
        if (signature !== lastRenderedSignature) {
            lastRenderedSignature = signature;
            if (state.phase === 'drawing' && !currentStroke && drawingSignature !== String(appliedDrawingVersion)) {
                strokes.splice(0, strokes.length, ...ownDrawing);
                redrawDrawing();
                appliedDrawingVersion = state.ownDrawingVersion;
            }
            drawLobby(state);
            if (state.phase === 'lobby') {
                roomArea.hidden = false;
                playArea.hidden = true;
                answerArea.hidden = true;
                showNotice('', false, true);
            } else if (state.phase === 'generating') {
                roomArea.hidden = true;
                playArea.hidden = true;
                answerArea.hidden = true;
                showNotice(state.hostId === playerId ? '絵描き歌をつくっています…' : '主催者が絵描き歌を準備しています…', false);
            } else if (state.phase === 'drawing') {
                roomArea.hidden = true;
                answerArea.hidden = true;
                showNotice('', false, true);
                renderDrawingRound(state);
            } else if (['voting', 'turnResult'].includes(state.phase)) {
                roomArea.hidden = true;
                playArea.hidden = true;
                showNotice('', false, true);
                renderTurnAnswer(state);
            } else if (state.phase === 'finished') {
                roomArea.hidden = true;
                playArea.hidden = true;
                showNotice('', false, true);
                renderFinalResults(state);
            }
        }
        if (state.phase === 'drawing') setTimer(state.lineEndsAt, state.lineIndex, state.round.song.length);
        else timerEnd = 0;
        const startButton = document.getElementById('startGame');
        startButton.hidden = state.hostId !== playerId;
        startButton.disabled = state.players.length < 1;
    }

    function drawLobby(state) {
        document.getElementById('roomCode').textContent = state.code;
        const list = document.getElementById('lobbyPlayers');
        list.replaceChildren();
        state.players.forEach(player => {
            const item = document.createElement('li');
            item.className = player.online ? 'online' : 'offline';
            item.textContent = `${player.name}${player.id === state.hostId ? ' · 主催者' : ''}${player.online ? '' : ' · 再接続待ち'}`;
            list.appendChild(item);
        });
        document.getElementById('roomSettings').textContent = `${state.settings.turns}ターン · ${state.settings.genre} · ${state.settings.difficulty} · ${state.players.length}/4人`;
        document.getElementById('lobbyMessage').textContent = state.hostId === playerId
            ? '参加者がそろったらゲームを始めてください。1人でも遊べます。'
            : '主催者がゲームを始めるまでお待ちください。';
    }

    function renderDrawingRound(state) {
        setupCard.hidden = true;
        roomArea.hidden = true;
        playArea.hidden = false;
        document.getElementById('playTitle').textContent = `第${state.roundIndex + 1}ターン · 歌をきいて描こう`;
        document.getElementById('roundMeta').textContent = state.players.length === 1
            ? `第${state.roundIndex + 1}ターン · ひとりでプレイ`
            : `${state.players.length}人でプレイ中 · あなたの得点 ${state.players.find(player => player.id === playerId)?.score || 0}点`;
        songIndex = state.lineIndex;
        const song = state.round.song;
        document.getElementById('currentLyric').textContent = song[songIndex].line;
        document.getElementById('songCounter').textContent = `${songIndex + 1} / ${song.length}`;
        const progress = document.getElementById('songProgress');
        progress.replaceChildren();
        song.forEach((step, index) => {
            const marker = document.createElement('span');
            if (index < songIndex) marker.className = 'passed';
            if (index === songIndex) marker.className = 'active';
            progress.appendChild(marker);
        });
        document.getElementById('songEncouragement').textContent = songIndex === song.length - 1
            ? 'さいごの行です。表示が終わると答え合わせです。'
            : '歌のとおりに自由に描いてみてね。全員で同時に進みます。';
        const canDraw = state.phase === 'drawing';
        drawingCanvas.classList.toggle('drawing-disabled', !canDraw);
    }

    function renderTurnAnswer(state) {
        setupCard.hidden = true;
        answerArea.hidden = false;
        document.getElementById('answerSectionIndex').textContent = `03 / TURN ${state.roundIndex + 1}`;
        document.getElementById('answerTitle').textContent = state.phase === 'voting' ? 'じゃーん！ 作品を見てみよう' : 'このターンの結果';
        document.getElementById('answerTopic').textContent = `お題は「${state.round.topic}」！`;
        document.getElementById('answerNote').textContent = state.round.answer_note || '歌に出てきた形がお手本のどこにあるか見比べてみよう。';
        document.getElementById('roundGallery').hidden = false;
        document.getElementById('finalResults').hidden = true;
        document.getElementById('finalActions').hidden = true;
        document.getElementById('quitAnswer').hidden = false;
        const isMultiplayer = state.players.length > 1;
        renderRoundGallery(state, isMultiplayer);
        renderVotePanel(state);
        renderRoundScore(state);
        const advance = document.getElementById('advanceTurn');
        advance.hidden = state.phase !== 'turnResult' || state.hostId !== playerId;
        advance.disabled = false;
        advance.querySelector('span:first-child').textContent = state.roundIndex + 1 >= state.settings.turns
            ? (isMultiplayer ? '最終結果を見る' : '作品を見返す')
            : '次のターンへ';
        document.getElementById('answerActionMessage').textContent = state.phase === 'voting'
            ? (state.players.length === 1 ? 'お手本と見比べたら次のターンへ進めます。' : '投票または話し合いで、このターンの得点を決めましょう。')
            : state.hostId === playerId ? '準備ができたら次へ進んでください。' : '主催者が次へ進むのを待っています。';
    }

    function renderRoundGallery(state, showAll) {
        const gallery = document.getElementById('roundGallery');
        gallery.replaceChildren();
        state.players.forEach(player => {
            if (!showAll && player.id !== playerId) return;
            const card = document.createElement('article');
            card.className = 'work-card';
            const heading = document.createElement('div');
            heading.className = 'work-heading';
            const name = document.createElement('strong');
            name.textContent = `${player.name}${player.id === playerId ? '（あなた）' : ''}`;
            const points = document.createElement('span');
            points.textContent = state.players.length === 1
                ? 'あなたの作品'
                : state.phase === 'voting'
                    ? (state.players.length === 2 ? '話し合い中' : `${(state.voteCounts || {})[player.id] || 0}票`)
                    : `${state.roundScores?.[player.id] || 0}点`;
            heading.append(name, points);
            const canvasWrap = document.createElement('div');
            canvasWrap.className = 'comparison-canvas';
            const canvas = makeArtCanvas(state.drawings?.[player.id] || []);
            canvasWrap.appendChild(canvas);
            card.append(heading, canvasWrap);
            if (state.phase === 'voting' && state.players.length >= 3 && player.id !== playerId && !state.votes?.[playerId]) {
                const vote = document.createElement('button');
                vote.className = 'vote-button';
                vote.type = 'button';
                vote.textContent = `${player.name}さんに投票`;
                vote.addEventListener('click', () => castVote(player.id));
                card.appendChild(vote);
            } else if (state.votes?.[playerId] === player.id) {
                const voted = document.createElement('p');
                voted.className = 'vote-confirmation';
                voted.textContent = 'あなたの投票先';
                card.appendChild(voted);
            }
            gallery.appendChild(card);
        });
        const targetCard = document.createElement('article');
        targetCard.className = 'work-card target-work';
        targetCard.innerHTML = '<div class="work-heading"><strong>AIのお手本</strong><span>ANSWER</span></div>';
        const targetWrap = document.createElement('div');
        targetWrap.className = 'comparison-canvas';
        const target = document.createElement('canvas');
        target.width = BASE_WIDTH;
        target.height = BASE_HEIGHT;
        drawTarget(state.round.shapes, target);
        targetWrap.appendChild(target);
        targetCard.appendChild(targetWrap);
        gallery.appendChild(targetCard);
    }

    function renderVotePanel(state) {
        const panel = document.getElementById('votePanel');
        panel.replaceChildren();
        panel.hidden = state.phase !== 'voting' || state.players.length === 1;
        if (panel.hidden) return;
        if (state.players.length === 2) {
            const title = document.createElement('h3');
            title.textContent = '話し合いで、このターンの1点を決めよう';
            panel.appendChild(title);
            if (state.hostId === playerId) {
                const options = document.createElement('div');
                options.className = 'decision-options';
                state.players.forEach(player => {
                    const button = document.createElement('button');
                    button.className = 'vote-button';
                    button.type = 'button';
                    button.textContent = `${player.name}に1点`;
                    button.addEventListener('click', () => decideWinners([player.id]));
                    options.appendChild(button);
                });
                const tie = document.createElement('button');
                tie.className = 'secondary-button';
                tie.type = 'button';
                tie.textContent = '決着なし・両者に1点';
                tie.addEventListener('click', () => decideWinners(state.players.map(player => player.id)));
                options.appendChild(tie);
                panel.appendChild(options);
            } else {
                const wait = document.createElement('p');
                wait.textContent = '主催者が話し合いの結果を入力します。';
                panel.appendChild(wait);
            }
        } else {
            const title = document.createElement('h3');
            title.textContent = state.votes?.[playerId] ? '投票しました。みんなの投票を待っています。' : '自分以外の作品から1枚に投票してください';
            panel.appendChild(title);
            const count = document.createElement('p');
            const submitted = Object.keys(state.votes || {}).length;
            count.textContent = `投票 ${submitted} / ${state.players.length}人`;
            panel.appendChild(count);
        }
    }

    function renderRoundScore(state) {
        const panel = document.getElementById('roundScorePanel');
        panel.replaceChildren();
        panel.hidden = state.phase !== 'turnResult';
        if (panel.hidden) return;
        const heading = document.createElement('h3');
        heading.textContent = state.players.length === 1 ? 'ひとりでお手本と答え合わせ' : 'このターンの得点';
        panel.appendChild(heading);
        if (state.players.length === 1) return;
        const list = document.createElement('ul');
        state.players.forEach(player => {
            const item = document.createElement('li');
            item.textContent = `${player.name}：${state.roundScores?.[player.id] || 0}点${state.roundWinnerIds?.includes(player.id) ? ' · このターンの最多得点' : ''}`;
            list.appendChild(item);
        });
        panel.appendChild(list);
    }

    function renderFinalResults(state) {
        setupCard.hidden = true;
        answerArea.hidden = false;
        document.getElementById('answerSectionIndex').textContent = '04 / FINAL RESULTS';
        document.getElementById('answerTitle').textContent = state.players.length === 1 ? 'ぜんぶの作品を見返そう' : 'ゲーム結果！';
        document.getElementById('answerTopic').textContent = state.players.length === 1
            ? `${state.settings.turns}ターンおつかれさまでした！`
            : championText(state);
        document.getElementById('answerNote').textContent = state.players.length === 1
            ? '各ターンで描いた作品とお手本を見比べられます。'
            : `全${state.settings.turns}ターンの合計得点と、各ターンの最多得点作品です。`;
        document.getElementById('votePanel').hidden = true;
        document.getElementById('roundScorePanel').hidden = true;
        document.getElementById('roundGallery').hidden = true;
        document.getElementById('answerActionMessage').textContent = '';
        document.getElementById('advanceTurn').hidden = true;
        document.getElementById('quitAnswer').hidden = true;
        document.getElementById('finalActions').hidden = false;
        document.getElementById('leaveGame').textContent = state.hostId === playerId ? '新しいゲーム' : '結果を閉じる';
        const results = document.getElementById('finalResults');
        results.hidden = false;
        results.replaceChildren();
        if (state.players.length > 1) {
            const scores = document.createElement('ul');
            scores.className = 'final-score-list';
            [...state.players].sort((a, b) => b.score - a.score).forEach(player => {
                const item = document.createElement('li');
                item.textContent = `${player.name} — ${player.score}点${state.championIds.includes(player.id) ? ' · 優勝' : ''}`;
                scores.appendChild(item);
            });
            results.appendChild(scores);
        }
        (state.roundResults || []).forEach(result => {
            const section = document.createElement('section');
            section.className = 'final-round';
            const title = document.createElement('h3');
            title.textContent = `第${result.turn}ターン「${result.topic}」`;
            section.appendChild(title);
            const winners = document.createElement('p');
            if (result.playerCount === 1) winners.textContent = 'ひとりで描いた作品';
            else winners.textContent = result.winnerIds.length
                ? `最多得点：${result.winnerIds.map(id => result.playerNames?.[id] || state.players.find(player => player.id === id)?.name || '参加者').join('・')}`
                : '最多得点の作品はありません';
            section.appendChild(winners);
            const works = document.createElement('div');
            works.className = 'final-work-grid';
            const displayedIds = result.playerCount === 1
                ? Object.keys(result.drawings || {})
                : result.winnerIds;
            displayedIds.forEach(id => {
                const card = document.createElement('article');
                card.className = 'work-card';
                const head = document.createElement('div');
                head.className = 'work-heading';
                const label = document.createElement('strong');
                label.textContent = result.playerNames?.[id] || state.players.find(player => player.id === id)?.name || '参加者';
                head.appendChild(label);
                const canvasWrap = document.createElement('div');
                canvasWrap.className = 'comparison-canvas';
                canvasWrap.appendChild(makeArtCanvas(result.drawings?.[id] || []));
                card.append(head, canvasWrap);
                works.appendChild(card);
            });
            if (result.playerCount === 1) {
                const targetCard = document.createElement('article');
                targetCard.className = 'work-card target-work';
                targetCard.innerHTML = '<div class="work-heading"><strong>AIのお手本</strong><span>ANSWER</span></div>';
                const targetWrap = document.createElement('div');
                targetWrap.className = 'comparison-canvas';
                const target = document.createElement('canvas');
                target.width = BASE_WIDTH;
                target.height = BASE_HEIGHT;
                drawTarget(result.shapes, target);
                targetWrap.appendChild(target);
                targetCard.appendChild(targetWrap);
                works.appendChild(targetCard);
            }
            section.appendChild(works);
            results.appendChild(section);
        });
    }

    function championText(state) {
        const names = state.players.filter(player => state.championIds.includes(player.id)).map(player => player.name);
        return names.length > 1 ? `同率優勝！ ${names.join('・')}さん` : `${names[0] || 'みんな'}が優勝！`;
    }

    async function castVote(targetId) {
        try {
            await roomAction('vote', { targetId });
            await pollRoom();
        } catch (error) { showNotice(error.message, true); }
    }

    async function decideWinners(winnerIds) {
        try {
            await roomAction('decision', { winnerIds });
            await pollRoom();
        } catch (error) { showNotice(error.message, true); }
    }

    function setTimer(lineEndsAt, index, total) {
        timerEnd = lineEndsAt - serverClockOffset;
        const fill = document.getElementById('timerFill');
        fill.style.width = `${Math.max(0, Math.min(100, (timerEnd - Date.now()) / 10000 * 100))}%`;
        document.getElementById('timerLabel').textContent = `残り ${Math.max(0, Math.ceil((timerEnd - Date.now()) / 1000))} 秒`;
        document.getElementById('songCounter').textContent = `${index + 1} / ${total}`;
    }

    function updateTimerDisplay() {
        if (!timerEnd) return;
        const remaining = Math.max(0, timerEnd - Date.now());
        document.getElementById('timerFill').style.width = `${Math.min(100, remaining / 10000 * 100)}%`;
        document.getElementById('timerLabel').textContent = `残り ${Math.ceil(remaining / 1000)} 秒`;
    }

    function startStroke(event) {
        if (!roomState || roomState.phase !== 'drawing' || (event.button !== 0 && event.pointerType === 'mouse')) return;
        event.preventDefault();
        drawingCanvas.setPointerCapture(event.pointerId);
        currentStroke = {
            color: document.getElementById('brushColor').value,
            size: Number(document.getElementById('brushSize').value),
            tool: activeTool,
            points: [canvasPoint(event)]
        };
        strokes.push(currentStroke);
        redrawDrawing();
    }

    function continueStroke(event) {
        if (!currentStroke) return;
        event.preventDefault();
        currentStroke.points.push(canvasPoint(event));
        redrawDrawing();
    }

    function finishStroke() {
        if (!currentStroke) return;
        currentStroke = null;
        saveDrawing();
    }

    function canvasPoint(event) {
        const bounds = drawingCanvas.getBoundingClientRect();
        return { x: (event.clientX - bounds.left) * BASE_WIDTH / bounds.width, y: (event.clientY - bounds.top) * BASE_HEIGHT / bounds.height };
    }

    function redrawDrawing() {
        drawStrokes(drawingContext, strokes);
    }

    function drawStrokes(context, drawingStrokes) {
        context.clearRect(0, 0, BASE_WIDTH, BASE_HEIGHT);
        drawingStrokes.forEach(stroke => {
            const first = stroke.points?.[0];
            if (!first) return;
            context.save();
            context.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
            context.strokeStyle = stroke.color;
            context.lineWidth = Number(stroke.size) || 9;
            context.lineCap = 'round';
            context.lineJoin = 'round';
            context.beginPath();
            context.moveTo(first.x, first.y);
            if (stroke.points.length === 1) context.lineTo(first.x + 0.1, first.y + 0.1);
            else stroke.points.slice(1).forEach(point => context.lineTo(point.x, point.y));
            context.stroke();
            context.restore();
        });
    }

    function makeArtCanvas(drawingStrokes) {
        const canvas = document.createElement('canvas');
        canvas.width = BASE_WIDTH;
        canvas.height = BASE_HEIGHT;
        const context = canvas.getContext('2d');
        context.fillStyle = '#fffefa';
        context.fillRect(0, 0, BASE_WIDTH, BASE_HEIGHT);
        drawStrokes(context, drawingStrokes);
        return canvas;
    }

    function drawTarget(shapes, canvas) {
        const context = canvas.getContext('2d');
        context.clearRect(0, 0, BASE_WIDTH, BASE_HEIGHT);
        context.save();
        context.lineCap = 'round';
        context.lineJoin = 'round';
        shapes.forEach(shape => {
            context.beginPath();
            context.fillStyle = shape.fill;
            context.strokeStyle = shape.stroke;
            context.lineWidth = Number(shape.lineWidth) * Math.min(BASE_WIDTH, BASE_HEIGHT) / 1000;
            if (shape.type === 'circle') context.arc(scaleX(shape.x), scaleY(shape.y), scaleRadius(shape.r), 0, Math.PI * 2);
            else if (shape.type === 'ellipse') context.ellipse(scaleX(shape.x), scaleY(shape.y), scaleX(shape.rx), scaleY(shape.ry), 0, 0, Math.PI * 2);
            else if (shape.type === 'line') { context.moveTo(scaleX(shape.x1), scaleY(shape.y1)); context.lineTo(scaleX(shape.x2), scaleY(shape.y2)); }
            else if (shape.type === 'triangle') { context.moveTo(scaleX(shape.x1), scaleY(shape.y1)); context.lineTo(scaleX(shape.x2), scaleY(shape.y2)); context.lineTo(scaleX(shape.x3), scaleY(shape.y3)); context.closePath(); }
            else if (shape.type === 'rect') context.rect(scaleX(shape.x), scaleY(shape.y), scaleX(shape.w), scaleY(shape.h));
            if (shape.type !== 'line') context.fill();
            context.stroke();
        });
        context.restore();
    }

    function scaleX(value) { return clamp(value) * BASE_WIDTH / 1000; }
    function scaleY(value) { return clamp(value) * BASE_HEIGHT / 1000; }
    function scaleRadius(value) { return Math.max(1, clamp(value) * Math.min(BASE_WIDTH, BASE_HEIGHT) / 1000); }
    function clamp(value) { return Math.max(0, Math.min(1000, Number(value))); }

    async function saveDrawing() {
        if (!roomCode || !playerId || !roomState || roomState.phase !== 'drawing') return;
        try { await roomAction('drawing', { strokes }); } catch (error) { showNotice(error.message, true); }
    }

    function setTool(tool) {
        activeTool = tool;
        document.getElementById('penTool').classList.toggle('selected', tool === 'pen');
        document.getElementById('eraserTool').classList.toggle('selected', tool === 'eraser');
    }

    function undoStroke() {
        if (roomState?.phase !== 'drawing' || !strokes.length) return;
        strokes.pop();
        redrawDrawing();
        saveDrawing();
    }

    function clearDrawing() {
        if (roomState?.phase !== 'drawing') return;
        strokes.splice(0, strokes.length);
        redrawDrawing();
        saveDrawing();
    }

    function setButtonLoading(id, loading, label) {
        const button = document.getElementById(id);
        button.disabled = loading;
        button.textContent = label;
    }

    function showNotice(message, isError, hide = false) {
        if (hide) { notice.hidden = true; return; }
        notice.textContent = message;
        notice.classList.toggle('is-error', isError);
        notice.hidden = !message;
    }
})();
