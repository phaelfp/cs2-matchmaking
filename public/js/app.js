(() => {
  const socket = io();
  const currentUserId = window.CS2_APP.currentUserId;
  const initialMatchState = window.CS2_APP.initialMatchState;
  const totalLobbyInitial = window.CS2_APP.totalLobby;

  if (currentUserId) socket.emit('identify', currentUserId);

  const $ = (id) => document.getElementById(id);
  const lobbyGrid = $('lobbyGrid');
  const lobbyCount = $('lobbyCount');
  const progressRing = $('progressRing');
  const summaryTitle = $('summaryTitle');
  const summaryText = $('summaryText');
  const summaryEyebrow = $('summaryEyebrow');
  const lobbySummary = $('lobbySummary');
  const startTeamsBtn = $('startTeamsBtn');
  const loginBtn = $('loginBtn');
  const matchCard = $('matchCard');
  const phaseTitle = $('phaseTitle');
  const phaseText = $('phaseText');
  const phaseIcon = $('phaseIcon');
  const voteCount = $('voteCount');
  const voteTotal = $('voteTotal');
  const teamCTList = $('teamCTList');
  const teamTRList = $('teamTRList');
  const mapsGrid = $('mapsGrid');
  const resultCard = $('resultCard');
  const resultMap = $('resultMap');
  const connectCommand = $('connectCommand');
  const steamConnectLink = $('steamConnectLink');
  const rconStatus = $('rconStatus');
  const toast = $('toast');

  const serverLoading = $('serverLoading');
  const serverLoadingMessage = $('serverLoadingMessage');
  const loadingMapName = $('loadingMapName');

  let loadingStepTimer = null;
  let resultScrollTimer = null;

  const escapeHtml = (value = '') => String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');

  const imageForMap = (id) => `/maps/${encodeURIComponent(id)}.webp`;
  const prettyMapName = (id) => {
    const found = window.CS2_APP.maps.find((map) => map.id === id);
    return found ? found.name : String(id).replace(/^de_/, '').toUpperCase();
  };

  function setSteps(stage) {
    const order = ['lobby', 'teams', 'veto', 'connect', 'game'];
    const activeIndex = Math.max(0, order.indexOf(stage));
    document.querySelectorAll('.step').forEach((node, index) => {
      node.classList.toggle('active', index === activeIndex);
      node.classList.toggle('done', index < activeIndex);
    });
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove('show'), 2600);
  }

  function getPickedMap(state) {
    return state.maps.find((map) => map.status === 'picked') || null;
  }

  function resetLoadingSteps() {
    document.querySelectorAll('[data-loading-step]').forEach((step) => {
      step.classList.remove('active', 'completed');

      const icon = step.querySelector('.loading-step-icon');

      if (icon) {
        icon.textContent = '';
      }
    });

    const mapStep = document.querySelector('[data-loading-step="map"]');

    if (mapStep) {
      mapStep.classList.add('completed');

      const icon = mapStep.querySelector('.loading-step-icon');

      if (icon) {
        icon.textContent = '✓';
      }
    }
  }

  function activateLoadingStep(stepName) {
    const steps = Array.from(
      document.querySelectorAll('[data-loading-step]')
    );

    const activeIndex = steps.findIndex(
      (step) => step.dataset.loadingStep === stepName
    );

    steps.forEach((step, index) => {
      const icon = step.querySelector('.loading-step-icon');

      step.classList.toggle('active', index === activeIndex);
      step.classList.toggle('completed', index < activeIndex);

      if (!icon) return;

      if (index < activeIndex) {
        icon.textContent = '✓';
      } else {
        icon.textContent = '';
      }
    });
  }

  function showServerLoading(state) {
    clearTimeout(resultScrollTimer);
    clearTimeout(loadingStepTimer);

    resultCard.style.display = 'none';
    serverLoading.classList.add('visible');
    serverLoading.setAttribute('aria-busy', 'true');

    const pickedMap = getPickedMap(state);

    loadingMapName.textContent = pickedMap
      ? pickedMap.name
      : 'Mapa escolhido';

    serverLoadingMessage.textContent =
      'O veto terminou. Estamos carregando o mapa e configurando a partida no servidor dedicado.';

    resetLoadingSteps();

    requestAnimationFrame(() => {
      activateLoadingStep('server');
    });

    loadingStepTimer = setTimeout(() => {
      activateLoadingStep('match');

      serverLoadingMessage.textContent =
        'O mapa está sendo carregado. Agora estamos enviando os times e preparando o MatchZy.';
    }, 5000);

    // Leva o jogador para o loading somente uma vez.
    if (!serverLoading.dataset.scrolled) {
      serverLoading.dataset.scrolled = 'true';

      setTimeout(() => {
        serverLoading.scrollIntoView({
          behavior: 'smooth',
          block: 'center'
        });
      }, 150);
    }
  }

  function hideServerLoading() {
    clearTimeout(loadingStepTimer);

    serverLoading.classList.remove('visible');
    serverLoading.setAttribute('aria-busy', 'false');
    serverLoading.dataset.scrolled = '';
  }

  function renderLobby(data) {
    const count = data.players.length;
    const total = data.total || totalLobbyInitial;
    const complete = count === total;
    lobbyCount.textContent = `${count}/${total}`;
    progressRing.style.setProperty('--p', Math.min(100, (count / total) * 100));
    lobbySummary.classList.toggle('complete', complete);
    summaryEyebrow.textContent = complete ? 'Lobby completo' : 'Lobby aberto';
    summaryTitle.textContent = complete ? 'Pronto para o sorteio!' : 'Aguardando jogadores';
    summaryText.textContent = complete
      ? 'Todos chegaram. Sorteie as equipes para começar a fase de veto dos mapas.'
      : 'Convide seus amigos. A partida começa quando o lobby alcançar o número necessário de jogadores.';

    const cards = data.players.map((p) => `
      <article class="player-card ${String(p.id) === String(currentUserId) ? 'me' : ''}">
        <img src="${escapeHtml(p.avatar)}" alt="Avatar de ${escapeHtml(p.displayName)}">
        <strong title="${escapeHtml(p.displayName)}">${escapeHtml(p.displayName)}</strong>
        <small class="${String(p.id) === String(currentUserId) ? 'me-label' : ''}">${String(p.id) === String(currentUserId) ? 'Você' : 'Conectado'}</small>
      </article>`).join('');
    const empty = Array.from({ length: Math.max(0, total - count) }, () => `
      <article class="player-card empty"><div class="empty-avatar">?</div><strong>Aguardando</strong><small>Vaga disponível</small></article>`).join('');
    lobbyGrid.innerHTML = cards + empty;

    startTeamsBtn.classList.toggle('hidden', !complete);
    if (loginBtn) loginBtn.classList.toggle('hidden', complete);
    if (!window.CS2_APP.initialMatchState) setSteps('lobby');
  }

  const PHASES = {
    ct_ban: { title: 'CT banindo', text: 'O time Counter-Terrorists deve remover 2 mapas.', icon: '🛡️', stage: 'veto' },
    tr_ban: { title: 'TR banindo', text: 'O time Terrorists deve remover 3 mapas.', icon: '🔥', stage: 'veto' },
    ct_pick: { title: 'Decisão final do CT', text: 'O CT remove o penúltimo mapa; o mapa restante será jogado.', icon: '🎯', stage: 'veto' },
    done: { title: 'Veto finalizado', text: 'O mapa foi escolhido e o servidor está sendo preparado.', icon: '✅', stage: 'connect' }
  };
  const STATUS = { active:'Disponível', banned_ct:'Banido pelo CT', banned_tr:'Banido pelo TR', picked:'Mapa escolhido' };

  function isOnActingTeam(state) {
    if (!currentUserId) return false;
    const team = state.phase === 'tr_ban' ? state.teamTR : state.teamCT;
    return team.some((p) => String(p.id) === String(currentUserId));
  }

  function playerRow(p) {
    return `<div class="team-player"><img src="${escapeHtml(p.avatar)}" alt=""><span>${escapeHtml(p.displayName)}</span></div>`;
  }

  function renderMatch(state) {
    if (!state) { matchCard.style.display = 'none'; resultCard.style.display = 'none'; return; }
    matchCard.style.display = 'block';
    startTeamsBtn.classList.add('hidden');
    const phase = PHASES[state.phase] || PHASES.ct_ban;
    phaseTitle.textContent = phase.title;
    phaseText.textContent = phase.text;
    phaseIcon.textContent = phase.icon;
    voteCount.textContent = state.votedCount || 0;
    voteTotal.textContent = state.requiredVotes || 0;
    setSteps(phase.stage);

    teamCTList.innerHTML = state.teamCT.map(playerRow).join('');
    teamTRList.innerHTML = state.teamTR.map(playerRow).join('');
    const canVote = state.phase !== 'done' && isOnActingTeam(state);

    mapsGrid.innerHTML = state.maps.map((m) => {
      const votes = state.voteCounts[m.id] || 0;
      const disabled = m.status !== 'active' || !canVote;
      const buttonText = m.status === 'active' ? (canVote ? 'Votar' : 'Aguardando seu time') : STATUS[m.status];
      return `<button class="map-btn ${escapeHtml(m.status)}" data-map="${escapeHtml(m.id)}" ${disabled ? 'disabled' : ''}>
        <img src="${imageForMap(m.id)}" alt="${escapeHtml(m.name)}">
        <span class="map-copy"><strong>${escapeHtml(m.name)}</strong><span class="map-status">${escapeHtml(STATUS[m.status] || '')}</span><span class="map-votes">${escapeHtml(buttonText)} · ${votes} voto(s)</span></span>
      </button>`;
    }).join('');

    mapsGrid.querySelectorAll('.map-btn:not([disabled])').forEach((btn) => btn.addEventListener('click', () => socket.emit('veto:vote', btn.dataset.map)));

    const isPreparingServer =
      state.phase === 'done' &&
      !state.result;

    if (isPreparingServer) {
      showServerLoading(state);
      return;
    }

    if (state.result) {
      hideServerLoading();

      resultCard.style.display = 'block';
      resultMap.textContent = prettyMapName(state.result.map);
      connectCommand.textContent = state.result.connectCmd;
      steamConnectLink.href = state.result.steamUrl;

      rconStatus.textContent = state.result.rconOk
        ? 'Servidor atualizado via RCON com sucesso.'
        : 'A partida foi criada, mas não foi possível confirmar toda a configuração via RCON.';

      setSteps('connect');

      clearTimeout(resultScrollTimer);

      resultScrollTimer = setTimeout(() => {
        resultCard.scrollIntoView({
          behavior: 'smooth',
          block: 'center'
        });
      }, 250);
    } else {
      hideServerLoading();
      resultCard.style.display = 'none';
    }
  }

  socket.on('lobby:update', renderLobby);
  socket.on('lobby:reset', () => window.location.reload());
  socket.on('match:state', renderMatch);

  startTeamsBtn.addEventListener('click', () => socket.emit('lobby:startTeams'));
  $('copyConnectBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(connectCommand.innerText); showToast('Comando de conexão copiado!'); }
    catch { showToast('Selecione e copie o comando manualmente.'); }
  });

  if (initialMatchState) renderMatch(initialMatchState);
})();
