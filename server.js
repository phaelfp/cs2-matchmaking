const express = require('express');
const session = require('express-session');
const passport = require('passport');
const SteamStrategy = require('passport-steam').Strategy;
const fs = require('fs');
const path = require('path');
const Rcon = require('rcon-srcds').default; // Biblioteca RCON Source Engine

require('dotenv').config();

const app = express();

const PORT = process.env.PORT || 3000;
const STEAM_API_KEY = process.env.STEAM_API_KEY || 'SUA_STEAM_API_KEY';
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'SUA_RCON_PASSWORD';
const REALM_URL = `http://cs2.rfpereira.dev.br:3000`;
const MAX_USER = 2;
const CS2_PUBLIC_ADDR = process.env.CS2_PUBLIC_ADDR || 'ts.rfpereira.dev.br:27015';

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

// Armazenamento em memória
const activeMatches = new Map();
let lobbyPlayers = [];

function getMaps() {
  const data = fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf-8');
  return JSON.parse(data);
}

// --- 2. ENDPOINT HTTP PARA O MATCHZY CONSULTAR A PARTIDA ---
app.get('/api/match/:matchId', (req, res) => {
  const match = activeMatches.get(req.params.matchId);

  if (!match) {
    return res.status(404).json({ error: 'Partida não encontrada.' });
  }

  const matchZyJson = {
    matchid: match.id,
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
  console.log(matchZyJson);
  res.json(matchZyJson);
});

// --- 3. FUNÇÃO RCON ---
async function sendRconLoadMatch(matchId) {
  const rcon = new Rcon({ host: CS2_SERVER.host, port: CS2_SERVER.port });

  try {
    await rcon.authenticate(CS2_SERVER.password);
    console.log('Conectado ao RCON do CS2 com sucesso!');

    const matchUrl = `${REALM_URL}/api/match/${matchId}`;
    const response = await rcon.execute(`matchzy_loadmatch_url "${matchUrl}"`);
    console.log('Url:', matchUrl);
    console.log('Resposta do MatchZy:', response);

    await rcon.disconnect();
    return true;
  } catch (error) {
    console.error('Erro na conexão RCON:', error);
    try { await rcon.disconnect(); } catch (_) {}
    return false;
  }
}

// --- 4. ROTAS DA APLICAÇÃO ---

// Autenticação
app.get('/auth/steam', passport.authenticate('steam', { failureRedirect: '/' }));

app.get('/auth/steam/return',
  passport.authenticate('steam', { failureRedirect: '/' }),
  (req, res) => {
    const exists = lobbyPlayers.some(p => p.id === req.user.id);
    if (!exists && lobbyPlayers.length < MAX_USER) {
      lobbyPlayers.push({
        id: req.user.id,
        displayName: req.user.displayName,
        avatar: req.user._json.avatarfull
      });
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
    match: req.session.currentMatch || null,
    serverAddr: CS2_PUBLIC_ADDR
  });
});

// UNIFICADO: Criar partida, dividir times e avisar o MatchZy via RCON
app.post('/create-match', async (req, res) => {
  if (lobbyPlayers.length < MAX_USER) {
    return res.status(400).send(`São necessários ${MAX_USER} jogadores no lobby.`);
  }

  const selectedMap = req.body.mapId || 'de_mirage';

  // Embaralha
  const shuffled = [...lobbyPlayers].sort(() => 0.5 - Math.random());
  
  // Formato para o MatchZy: { "SteamID64": "Nome" }
  const teamCT_Rcon = {};
  const teamTR_Rcon = {};

  shuffled.slice(0, MAX_USER / 2).forEach(p => { teamCT_Rcon[p.id] = p.displayName; });
  shuffled.slice(MAX_USER / 2, MAX_USER).forEach(p => { teamTR_Rcon[p.id] = p.displayName; });

  const matchId = `match_${Date.now()}`;
  const matchData = {
    id: matchId,
    map: selectedMap,
    teamCT: teamCT_Rcon,
    teamTR: teamTR_Rcon
  };

  // Salva no Map em memória para o endpoint /api/match/
  activeMatches.set(matchId, matchData);

  // Guarda na sessão do Express para renderizar na View EJS se necessário
  req.session.currentMatch = {
    map: selectedMap,
    teamCT: shuffled.slice(0, MAX_USER / 2),
    teamTR: shuffled.slice(MAX_USER / 2, MAX_USER),
    createdAt: new Date()
  };

  // Dispara comando via RCON
  const success = await sendRconLoadMatch(matchId);

  if (success) {
    res.redirect('/?status=match_loaded');
  } else {
    res.status(500).send('Erro ao conectar ao servidor de CS2 via RCON.');
  }
});

// Limpar lobby
app.post('/reset-lobby', (req, res) => {
  lobbyPlayers = [];
  req.session.currentMatch = null;
  res.redirect('/');
});

app.listen(PORT, () => {
  console.log(`Servidor rodando em: ${REALM_URL}`);
});
