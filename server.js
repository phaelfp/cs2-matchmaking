const express = require('express');
const session = require('express-session');
const passport = require('passport');
const SteamStrategy = require('passport-steam').Strategy;
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');
const Rcon = require('rcon-srcds').default; // Biblioteca RCON Source Engine

require('dotenv').config();

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer);

const PORT = process.env.PORT || 3000;
const STEAM_API_KEY = process.env.STEAM_API_KEY || 'SUA_STEAM_API_KEY';
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'SUA_RCON_PASSWORD';
const REALM_URL = process.env.REALM_URL || 'https://cs2.rfpereira.dev.br';
// Tamanho total do lobby (5 CT + 5 TR). Configurável via .env (MAX_USER).
const MAX_USER = parseInt(process.env.MAX_USER, 10) || 10;
const CS2_PUBLIC_ADDR = process.env.CS2_PUBLIC_ADDR || 'cs.server.com:27015';

// --- 1. MIDDLEWARES (DEVEM VIR ANTES DE TODAS AS ROTAS) ---
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

app.use(session({
  secret: process.env.SESSION_SECRET || 'cs2_secret_key_session',
  resave: false,
  saveUninitialized: true
}));

passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((obj, done) => done(null, obj));

passport.use(new SteamStrategy({
    returnURL: `${REALM_URL}/auth/steam/return`,
    realm: REALM_URL,
    apiKey: STEAM_API_KEY
  },
  (identifier, profile, done) => done(null, profile)
));

app.use(passport.initialize());
app.use(passport.session());

app.set('view engine', 'ejs');

// Configurações do seu servidor dedicado de CS2
const CS2_SERVER = {
  host: process.env.CS2_HOST || '127.0.0.1',
  port: parseInt(process.env.CS2_PORT, 10) || 27015,
  password: RCON_PASSWORD
};

// --- ESTADO EM MEMÓRIA ---
const activeMatches = new Map(); // matchId -> dados consultados pelo MatchZy
let lobbyPlayers = [];           // jogadores logados aguardando no lobby
let matchState = null;           // estado da sessão atual de times/veto (null = nenhuma em andamento)

function getMaps() {
  const data = fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf-8');
  return JSON.parse(data);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- CONFIGURAÇÃO DO FLUXO DE VETO ---
// Ordem: CT bane 2 (mais votados) -> TR bane 3 (mais votados) -> CT escolhe 1 dos 2 restantes -> done
const VETO_PHASE_ORDER = ['ct_ban', 'tr_ban', 'ct_pick', 'done'];
const VETO_PHASE_CONFIG = {
  ct_ban: { team: 'CT', count: 2, action: 'ban' },
  tr_ban: { team: 'TR', count: 3, action: 'ban' },
  ct_pick: { team: 'CT', count: 1, action: 'pick' }
};

function actingTeamPlayers(phase) {
  if (!matchState) return [];
  const cfg = VETO_PHASE_CONFIG[phase];
  if (!cfg) return [];
  return cfg.team === 'CT' ? matchState.teamCT : matchState.teamTR;
}

// Retorna a versão do estado que é enviada para os clientes
// (contagens de votos, não quem votou em quê)
function publicMatchState() {
  if (!matchState) return null;

  const voteCounts = {};
  Object.values(matchState.votes).forEach((mapId) => {
    voteCounts[mapId] = (voteCounts[mapId] || 0) + 1;
  });

  const acting = actingTeamPlayers(matchState.phase);

  return {
    phase: matchState.phase,
    teamCT: matchState.teamCT,
    teamTR: matchState.teamTR,
    maps: matchState.maps,
    voteCounts,
    votedCount: Object.keys(matchState.votes).length,
    requiredVotes: acting.length,
    remainingActions: matchState.remainingActions ?? 0,
    result: matchState.result || null
  };
}

function broadcastMatchState() {
  io.emit('match:state', publicMatchState());
}

function broadcastLobby() {
  io.emit('lobby:update', { players: lobbyPlayers, total: MAX_USER });
}

function handleVote(socket, mapId) {
  if (!matchState || matchState.phase === 'done') return;

  const steamId = socket.data.steamId;
  if (!steamId) return; // socket ainda não se identificou

  const cfg = VETO_PHASE_CONFIG[matchState.phase];
  if (!cfg) return;

  const acting = actingTeamPlayers(matchState.phase);
  const isOnActingTeam = acting.some((p) => p.id === steamId);
  if (!isOnActingTeam) return; // só o time da vez pode votar nesta fase

  const mapEntry = matchState.maps.find((m) => m.id === mapId && m.status === 'active');
  if (!mapEntry) return; // mapa inválido ou já banido/escolhido

  matchState.votes[steamId] = mapId; // um voto por jogador; pode trocar antes da fase fechar
  broadcastMatchState();

  const allVoted = acting.every((p) => matchState.votes[p.id]);
  if (allVoted) resolveVetoPhase();
}

function resolveVetoPhase() {
  const cfg = VETO_PHASE_CONFIG[matchState.phase];

  const counts = {};
  Object.values(matchState.votes).forEach((mapId) => {
    counts[mapId] = (counts[mapId] || 0) + 1;
  });

  // Embaralha antes de ordenar para que empates sejam desempatados aleatoriamente
  const candidates = shuffle(matchState.maps.filter((m) => m.status === 'active'));
  candidates.sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0));

  const chosen = candidates[0];
  if (chosen) {
    chosen.status = cfg.action === 'ban'
      ? (cfg.team === 'CT' ? 'banned_ct' : 'banned_tr')
      : 'picked';
  }

  matchState.remainingActions = (matchState.remainingActions || 0) - 1;
  matchState.votes = {};

  if (matchState.remainingActions > 0) {
    broadcastMatchState();
    return;
  }

  const idx = VETO_PHASE_ORDER.indexOf(matchState.phase);
  matchState.phase = VETO_PHASE_ORDER[idx + 1];
  if (matchState.phase === 'done') {
    finalizeMatch();
  } else {
    matchState.remainingActions = VETO_PHASE_CONFIG[matchState.phase].count;
    broadcastMatchState();
  }
}

// --- FUNÇÃO RCON ---
async function sendRconLoadMatch(matchId, mapId) {
  try {
    // 1) Troca para o mapa escolhido no veto
    const rconChangeMap = await connectRconWithRetry();
    console.log(`Conectado ao RCON — trocando mapa para ${mapId}...`);
    // Se o mapa vier de uma workshop collection (ex: remakes como de_cache
    // em alguns setups), troque este comando para:
    //   ds_workshop_changelevel <workshop_id>
    // "changelevel" funciona para os mapas nativos do CS2 (mirage, inferno,
    // nuke, ancient, anubis, dust2, vertigo, train).
    await rconChangeMap.execute(`changelevel ${mapId}`);
    await rconChangeMap.disconnect();

    // 2) Espera o mapa terminar de carregar antes de mandar o próximo comando
    await wait(parseInt(process.env.CS2_CHANGELEVEL_DELAY_MS, 10) || 8000);

    // 3) Agora sim carrega a partida (times + integração MatchZy)
    const rcon = await connectRconWithRetry();
    console.log('Conectado ao RCON do CS2 com sucesso!');

    const matchUrl = `${REALM_URL}/api/match/${matchId}`;
    const response = await rcon.execute(`matchzy_loadmatch_url "${matchUrl}"`);
    console.log('Url:', matchUrl);
    console.log('Resposta do MatchZy:', response);

    await rcon.disconnect();
    return true;
  } catch (error) {
    console.error('Erro na conexão RCON:', error);
    return false;
  }
}

async function finalizeMatch() {
  const pickedMap = matchState.maps.find((m) => m.status === 'picked');
  // fallback de segurança: se por algum motivo não sobrou um mapa "picked", usa o primeiro ativo restante
  const finalMap = pickedMap ? pickedMap.id : matchState.maps.find((m) => m.status === 'active').id;

  const matchId = `match_${Date.now()}`;
  const teamCT_Rcon = {};
  const teamTR_Rcon = {};
  matchState.teamCT.forEach((p) => { teamCT_Rcon[p.id] = p.displayName; });
  matchState.teamTR.forEach((p) => { teamTR_Rcon[p.id] = p.displayName; });

  const matchData = {
    id: matchId,
    map: finalMap,
    teamCT: teamCT_Rcon,
    teamTR: teamTR_Rcon
  };
  activeMatches.set(matchId, matchData);

  const rconOk = await sendRconLoadMatch(matchId, finalMap);

  const connectCmd = `connect ${CS2_PUBLIC_ADDR}`;
  const steamUrl = `steam://connect/${CS2_PUBLIC_ADDR}`;

  matchState.result = { matchId, map: finalMap, connectCmd, steamUrl, rconOk };
  broadcastMatchState();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectRconWithRetry(maxAttempts = 6, delayMs = 2000) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const rcon = new Rcon({ host: CS2_SERVER.host, port: CS2_SERVER.port });
    try {
      await rcon.authenticate(CS2_SERVER.password);
      return rcon;
    } catch (error) {
      lastError = error;
      try { await rcon.disconnect(); } catch (_) {}
      await wait(delayMs);
    }
  }
  throw lastError;
}

// --- 2. ENDPOINT HTTP PARA O MATCHZY CONSULTAR A PARTIDA ---
app.get('/api/match/:matchId', (req, res) => {
  const match = activeMatches.get(req.params.matchId);

  if (!match) {
    return res.status(404).json({ error: 'Partida não encontrada.' });
  }

  const matchZyJson = {
    matchid: parseInt(match.id.toString().replace('match_', ''), 10),
    num_maps: 1,
    maplist: [match.map],
    skip_veto: true,
    side_type: "standard",
    players_per_team: MAX_USER / 2,
    team1: {
      name: "Counter-Terrorists",
      tag: "CT",
      players: match.teamCT
    },
    team2: {
      name: "Terrorists",
      tag: "TR",
      players: match.teamTR
    }
  };
  res.json(matchZyJson);
});

// --- 3. ROTAS DA APLICAÇÃO ---

// Autenticação
app.get('/auth/steam', passport.authenticate('steam', { failureRedirect: '/' }));

app.get('/auth/steam/return',
  (req, res, next) => { console.log('DEBUG url:', req.url, '| originalUrl:', req.originalUrl); next(); },
  passport.authenticate('steam', { failureRedirect: '/' }),
  (req, res) => {
    const exists = lobbyPlayers.some(p => p.id === req.user.id);
    if (!exists && lobbyPlayers.length < MAX_USER && !matchState) {
      lobbyPlayers.push({
        id: req.user.id,
        displayName: req.user.displayName,
        avatar: req.user._json.avatarfull
      });
      broadcastLobby();
    }
    res.redirect('/');
  }
);

app.get('/logout', (req, res) => {
  req.logout(() => {
    res.redirect('/');
  });
});

// Home
app.get('/', (req, res) => {
  const maps = getMaps();
  res.render('index', {
    user: req.user,
    players: lobbyPlayers,
    total_lobby: MAX_USER,
    maps: maps,
    matchState: publicMatchState(),
    serverAddr: CS2_PUBLIC_ADDR
  });
});

// Limpar lobby / reiniciar tudo
app.post('/reset-lobby', (req, res) => {
  lobbyPlayers = [];
  matchState = null;
  req.session.currentMatch = null;
  io.emit('lobby:reset');
  res.redirect('/');
});

// --- 4. SOCKET.IO: LOBBY EM TEMPO REAL + SELEÇÃO DE TIMES + VETO ---
io.on('connection', (socket) => {
  // Estado atual para quem acabou de conectar (ex: deu refresh na página)
  socket.emit('lobby:update', { players: lobbyPlayers, total: MAX_USER });
  if (matchState) socket.emit('match:state', publicMatchState());

  // O client manda o próprio SteamID64 (vindo da sessão renderizada no EJS)
  // para que o servidor saiba a qual time (CT/TR) esse socket pertence.
  socket.on('identify', (steamId) => {
    if (typeof steamId === 'string' && steamId) {
      socket.data.steamId = steamId;
    }
  });

  // Qualquer jogador do lobby cheio pode disparar a criação dos times
  socket.on('lobby:startTeams', () => {
    if (matchState) return; // já iniciado
    if (lobbyPlayers.length < MAX_USER) return;

    const shuffled = shuffle(lobbyPlayers);
    const half = MAX_USER / 2;

    const activeMaps = getMaps()
      .filter((m) => m.activePool)
      .map((m) => ({ id: m.id, name: m.name, status: 'active' }));

    matchState = {
      teamCT: shuffled.slice(0, half),
      teamTR: shuffled.slice(half, MAX_USER),
      maps: activeMaps,
      phase: 'ct_ban',
      votes: {},
      remainingActions: VETO_PHASE_CONFIG.ct_ban.count,
      result: null
    };

    broadcastMatchState();
  });

  socket.on('veto:vote', (mapId) => {
    if (typeof mapId === 'string') handleVote(socket, mapId);
  });
});

httpServer.listen(PORT, () => {
  console.log(`Servidor rodando em: ${REALM_URL}`);
});
