/* =========================================================================
 * COURT STRIKE 2v2 — Cliente Multijugador Online (Host-Authoritative)
 * Se integra de forma no invasiva sobre window.__volleyballGame
 * ========================================================================= */
(() => {
  'use strict';

  class OnlineMultiplayerManager {
    constructor(game) {
      this.game = game;
      this.socket = null;
      this.active = false;          // true durante una partida online
      this.inLobby = false;
      this.isHost = false;
      this.mySid = null;
      this.mySlot = -1;
      this.room = null;
      this.pingMs = 0;

      // Inputs remotos recibidos por el Host: remoteInputs[slot] = { ... }
      this.remoteInputs = {};
      // Mapa slot -> player.id actual (por si hay auto-switch cuando un equipo tiene 1 humano + 1 bot)
      this.onlineTeamHumanSlot = [-1, -1];

      // Cola de eventos de audio/FX que el Host acumula entre snapshots (30 Hz)
      this.pendingEvents = [];
      this.snapshotAccum = 0;
      this.inputSendAccum = 0;
      this.pendingClientEdges = {
        jump: false,
        primary: false,
        set: false,
        tip: false,
        explicitBumpKey: false,
        dive: false,
        switchPlayer: false
      };

      // Estado objetivo para interpolación suave en clientes
      this.clientTarget = null;
      this.lastSnapshotTime = 0;

      this.cacheUI();
      this.wireUI();
      this.hookGameMethods();
      this.checkUrlRoomParam();
    }

    cacheUI() {
      this.ui = {
        openBtn: document.getElementById('openOnlineBtn'),
        overlay: document.getElementById('onlineOverlay'),
        closeBtn: document.getElementById('closeOnlineBtn'),
        entryView: document.getElementById('onlineEntryView'),
        lobbyView: document.getElementById('onlineLobbyView'),
        nameInput: document.getElementById('onlineNameInput'),
        createBtn: document.getElementById('onlineCreateBtn'),
        codeInput: document.getElementById('onlineCodeInput'),
        joinBtn: document.getElementById('onlineJoinBtn'),
        errorBox: document.getElementById('onlineErrorBox'),
        noticeBox: document.getElementById('onlineNoticeBox'),

        roomCodeText: document.getElementById('lobbyRoomCode'),
        copyCodeBtn: document.getElementById('copyRoomCodeBtn'),
        copyLinkBtn: document.getElementById('copyRoomLinkBtn'),
        hostBadge: document.getElementById('lobbyHostBadge'),

        modeGroup: document.getElementById('lobbyModeGroup'),
        pointsGroup: document.getElementById('lobbyPointsGroup'),
        diffGroup: document.getElementById('lobbyDiffGroup'),
        slotsGrid: document.getElementById('lobbySlotsGrid'),
        schoolSel0: document.getElementById('lobbySchool0'),
        schoolSel1: document.getElementById('lobbySchool1'),

        readyBtn: document.getElementById('lobbyReadyBtn'),
        startBtn: document.getElementById('lobbyStartBtn'),
        leaveBtn: document.getElementById('lobbyLeaveBtn'),

        hudOnlineBadge: document.getElementById('hudOnlineBadge'),
        rematchBtn: document.getElementById('rematchBtn'),
        menuFromEndBtn: document.getElementById('menuFromEndBtn')
      };
    }

    wireUI() {
      const savedName = (() => {
        try { return localStorage.getItem('courtStrike_playerName') || ''; } catch (e) { return ''; }
      })();
      if (savedName && this.ui.nameInput) this.ui.nameInput.value = savedName;

      if (this.ui.openBtn) {
        this.ui.openBtn.addEventListener('click', () => {
          this.game.sound.init();
          this.openOnlineModal();
        });
      }

      if (this.ui.closeBtn) {
        this.ui.closeBtn.addEventListener('click', () => {
          if (this.room && this.socket) {
            this.socket.emit('leave_room_online');
          }
          this.closeOnlineModal();
        });
      }

      if (this.ui.createBtn) {
        this.ui.createBtn.addEventListener('click', () => {
          this.game.sound.init();
          this.connectSocket();
          const name = this.getPlayerName();
          this.clearError();
          this.socket.emit('create_room', {
            name,
            mode: this.game.settings.mode === '1v1' ? '1v1' : '2v2',
            targetPoints: this.game.settings.targetPoints,
            difficulty: this.game.settings.difficulty,
            schools: this.game.settings.schools,
            starter1v1: this.game.settings.starter1v1,
            devPair: this.game.settings.devPair,
            devSolo: this.game.settings.devSolo,
            devUnlocked: this.game.devSquadUnlocked
          });
        });
      }

      if (this.ui.joinBtn) {
        this.ui.joinBtn.addEventListener('click', () => {
          this.game.sound.init();
          const code = (this.ui.codeInput.value || '').trim().toUpperCase();
          if (code.length < 4) {
            this.showError('Ingresa el código de 4 caracteres de la sala.');
            return;
          }
          this.connectSocket();
          const name = this.getPlayerName();
          this.clearError();
          this.socket.emit('join_room_code', {
            code,
            name,
            devUnlocked: this.game.devSquadUnlocked
          });
        });
      }

      if (this.ui.codeInput) {
        this.ui.codeInput.addEventListener('input', () => {
          this.ui.codeInput.value = this.ui.codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
        });
        this.ui.codeInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') this.ui.joinBtn.click();
        });
      }

      if (this.ui.copyCodeBtn) {
        this.ui.copyCodeBtn.addEventListener('click', () => {
          if (!this.room) return;
          navigator.clipboard?.writeText(this.room.code).catch(() => {});
          this.showNotice(`Código ${this.room.code} copiado al portapapeles.`);
        });
      }

      if (this.ui.copyLinkBtn) {
        this.ui.copyLinkBtn.addEventListener('click', () => {
          if (!this.room) return;
          const url = `${window.location.origin}/?room=${this.room.code}`;
          navigator.clipboard?.writeText(url).catch(() => {});
          this.showNotice('Enlace directo de la sala copiado.');
        });
      }

      const wireLobbySeg = (groupEl, key, parser = v => v) => {
        if (!groupEl) return;
        groupEl.querySelectorAll('.seg-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            if (!this.isHost || !this.socket) return;
            this.socket.emit('update_lobby_settings', { [key]: parser(btn.dataset.val) });
          });
        });
      };
      wireLobbySeg(this.ui.modeGroup, 'mode');
      wireLobbySeg(this.ui.pointsGroup, 'targetPoints', v => parseInt(v, 10));
      wireLobbySeg(this.ui.diffGroup, 'difficulty');

      if (this.ui.readyBtn) {
        this.ui.readyBtn.addEventListener('click', () => {
          if (!this.socket) return;
          this.socket.emit('toggle_ready');
        });
      }

      if (this.ui.startBtn) {
        this.ui.startBtn.addEventListener('click', () => {
          if (!this.socket || !this.isHost) return;
          this.clearError();
          this.socket.emit('start_online_match');
        });
      }

      if (this.ui.leaveBtn) {
        this.ui.leaveBtn.addEventListener('click', () => {
          if (this.socket) this.socket.emit('leave_room_online');
          this.resetOnlineState();
          this.showEntryView();
        });
      }
    }

    getPlayerName() {
      const raw = (this.ui.nameInput?.value || '').trim().slice(0, 16) || 'Jugador';
      try { localStorage.setItem('courtStrike_playerName', raw); } catch (e) {}
      return raw;
    }

    checkUrlRoomParam() {
      try {
        const params = new URLSearchParams(window.location.search);
        const roomCode = (params.get('room') || '').trim().toUpperCase();
        if (roomCode.length >= 4 && this.ui.codeInput) {
          this.ui.codeInput.value = roomCode;
          this.openOnlineModal();
          this.showNotice(`Código ${roomCode} detectado. Escribe tu nombre y pulsa "Unirse".`);
        }
      } catch (e) {}
    }

    openOnlineModal() {
      if (this.ui.overlay) this.ui.overlay.classList.remove('hidden');
      this.inLobby = true;
      if (this.room) this.showLobbyView();
      else this.showEntryView();
    }

    closeOnlineModal() {
      if (this.ui.overlay) this.ui.overlay.classList.add('hidden');
      this.inLobby = false;
      this.resetOnlineState();
    }

    showEntryView() {
      this.ui.entryView?.classList.remove('hidden');
      this.ui.lobbyView?.classList.add('hidden');
    }

    showLobbyView() {
      this.ui.entryView?.classList.add('hidden');
      this.ui.lobbyView?.classList.remove('hidden');
      this.renderLobby();
    }

    showError(msg) {
      if (!this.ui.errorBox) return;
      this.ui.errorBox.textContent = msg;
      this.ui.errorBox.classList.remove('hidden');
    }

    clearError() {
      if (!this.ui.errorBox) return;
      this.ui.errorBox.textContent = '';
      this.ui.errorBox.classList.add('hidden');
    }

    showNotice(msg) {
      if (!this.ui.noticeBox) return;
      this.ui.noticeBox.textContent = msg;
      this.ui.noticeBox.classList.remove('hidden');
      clearTimeout(this._noticeTimer);
      this._noticeTimer = setTimeout(() => {
        this.ui.noticeBox?.classList.add('hidden');
      }, 3600);
    }

    resetOnlineState() {
      this.active = false;
      this.isHost = false;
      this.mySlot = -1;
      this.room = null;
      this.remoteInputs = {};
      this.pendingEvents = [];
      this.clientTarget = null;
      if (this.ui.hudOnlineBadge) this.ui.hudOnlineBadge.classList.add('hidden');
    }

    // =========================================================================
    // CONEXIÓN SOCKET.IO
    // =========================================================================
    connectSocket() {
      if (this.socket && this.socket.connected) return;
      if (typeof window.io === 'undefined') {
        this.showError('No se pudo cargar Socket.IO. Verifica tu conexión a internet o el servidor.');
        return;
      }
      if (!this.socket) {
        this.socket = window.io({
          transports: ['websocket', 'polling'],
          reconnection: true,
          reconnectionAttempts: 5
        });
        this.registerSocketEvents();
        setInterval(() => {
          if (this.socket && this.socket.connected && (this.active || this.room)) {
            this.socket.emit('ping_check', performance.now());
          }
        }, 2500);
      } else if (!this.socket.connected) {
        this.socket.connect();
      }
    }

    registerSocketEvents() {
      const s = this.socket;

      s.on('connected', (data) => {
        this.mySid = data.sid;
      });

      s.on('pong_check', (sentTs) => {
        this.pingMs = Math.max(1, Math.round((performance.now() - sentTs) / 2));
        this.updateOnlineHudBadge();
      });

      s.on('room_error', (data) => {
        this.showError(data.message || 'Ocurrió un error en la sala.');
      });

      s.on('room_notice', (data) => {
        if (data && data.message) this.showNotice(data.message);
      });

      s.on('room_joined', (data) => {
        this.mySid = data.sid;
        this.room = data.room;
        this.syncRoleFromRoom();
        this.clearError();
        this.showLobbyView();
      });

      s.on('room_updated', (room) => {
        this.room = room;
        this.syncRoleFromRoom();
        if (this.room.settings.devUnlocked && !this.game.devSquadUnlocked) {
          this.game.unlockDevSquad();
        }
        if (this.ui.lobbyView && !this.ui.lobbyView.classList.contains('hidden')) {
          this.renderLobby();
        }
      });

      s.on('room_left', () => {
        this.resetOnlineState();
        this.showEntryView();
      });

      s.on('match_started', (room) => {
        this.room = room;
        this.syncRoleFromRoom();
        this.startOnlineMatchClient();
      });

      s.on('returned_to_lobby', (room) => {
        this.room = room;
        this.syncRoleFromRoom();
        this.active = false;
        this.game.startDemo();
        this.openOnlineModal();
        this.showLobbyView();
        this.showNotice('El anfitrión regresó la sala al lobby.');
      });

      s.on('host_disconnected', (data) => {
        this.room = data.room;
        this.syncRoleFromRoom();
        this.active = false;
        this.game.startDemo();
        this.openOnlineModal();
        this.showLobbyView();
        this.showNotice(data.message || 'El anfitrión se desconectó.');
      });

      s.on('player_disconnected_in_match', (data) => {
        this.room = data.room;
        this.syncRoleFromRoom();
        if (this.active && this.isHost) {
          delete this.remoteInputs[data.slot];
          this.applyOnlineControlMapping();
          this.game.addFloatText(
            `⚡ ${data.name} salió — IA al relevo`,
            640, 170, '#f59e0b', 22, 3
          );
          this.queueEvent('floatText', [`⚡ ${data.name} salió — IA al relevo`, 640, 170, '#f59e0b', 22, 3]);
        }
      });

      s.on('remote_input', (payload) => {
        if (!this.active || !this.isHost) return;
        const slot = payload.slot;
        const prev = this.remoteInputs[slot] || this.emptyInput();
        // Acumular bordes (justPressed) para no perder ningún clic/salto entre ticks
        this.remoteInputs[slot] = {
          move: payload.move || 0,
          jumpHeld: !!payload.jumpHeld,
          holdBlock: !!payload.holdBlock,
          useMouseAim: !!payload.useMouseAim,
          mx: typeof payload.mx === 'number' ? payload.mx : 640,
          my: typeof payload.my === 'number' ? payload.my : 480,
          jump: prev.jump || !!payload.jump,
          primary: prev.primary || !!payload.primary,
          set: prev.set || !!payload.set,
          tip: prev.tip || !!payload.tip,
          explicitBumpKey: prev.explicitBumpKey || !!payload.explicitBumpKey,
          dive: prev.dive || !!payload.dive,
          switchPlayer: prev.switchPlayer || !!payload.switchPlayer
        };
      });

      s.on('state_snapshot', (snap) => {
        if (!this.active || this.isHost) return;
        this.receiveSnapshot(snap);
      });

      s.on('disconnect', () => {
        if (this.active) {
          this.active = false;
          this.game.startDemo();
          this.openOnlineModal();
          this.showEntryView();
          this.showError('Se perdió la conexión con el servidor.');
        }
      });
    }

    syncRoleFromRoom() {
      if (!this.room) return;
      this.isHost = this.room.hostSid === this.mySid;
      const me = this.room.players.find(p => p.sid === this.mySid);
      this.mySlot = me ? me.slot : -1;
    }

    emptyInput() {
      return {
        move: 0, jump: false, jumpHeld: false, primary: false, set: false,
        tip: false, explicitBumpKey: false, holdBlock: false, dive: false,
        useMouseAim: false, mx: 640, my: 480, switchPlayer: false
      };
    }

    // =========================================================================
    // RENDER DEL LOBBY ONLINE
    // =========================================================================
    renderLobby() {
      if (!this.room) return;
      const st = this.room.settings;
      const is1v1 = st.mode === '1v1';

      if (this.ui.roomCodeText) this.ui.roomCodeText.textContent = this.room.code;
      if (this.ui.hostBadge) {
        this.ui.hostBadge.textContent = this.isHost ? '👑 ERES EL ANFITRIÓN (HOST)' : '🎮 JUGADOR EN SALA';
      }

      const syncSeg = (groupEl, activeVal) => {
        if (!groupEl) return;
        groupEl.querySelectorAll('.seg-btn').forEach(btn => {
          btn.classList.toggle('active', String(btn.dataset.val) === String(activeVal));
          btn.disabled = !this.isHost;
          btn.style.opacity = this.isHost ? '1' : '0.68';
        });
      };
      syncSeg(this.ui.modeGroup, st.mode);
      syncSeg(this.ui.pointsGroup, st.targetPoints);
      syncSeg(this.ui.diffGroup, st.difficulty);

      // Escuelas por equipo
      const schools = this.game.getAvailableSchools();
      const myTeam = this.slotToTeam(this.mySlot, st.mode);
      [0, 1].forEach(teamIdx => {
        const container = teamIdx === 0 ? this.ui.schoolSel0 : this.ui.schoolSel1;
        if (!container) return;
        const canEdit = this.isHost || myTeam === teamIdx;
        container.innerHTML = '';
        schools.forEach((sc, sIdx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'school-btn' + (sc.isSecret ? ' dev-secret' : '') + (st.schools[teamIdx] === sIdx ? ' active' : '');
          btn.disabled = !canEdit;
          btn.style.opacity = canEdit ? '1' : '0.65';
          btn.innerHTML = `<span class="school-chip" style="background:linear-gradient(135deg, ${sc.home.primary} 55%, ${sc.home.secondary} 100%)"></span><span>${sc.name}</span>`;
          btn.addEventListener('click', () => {
            if (!canEdit || !this.socket) return;
            this.socket.emit('update_lobby_settings', {
              teamSchool: { team: teamIdx, school: sIdx }
            });
          });
          container.appendChild(btn);
        });
      });

      // Slots de jugadores
      if (this.ui.slotsGrid) {
        const slotDefs = is1v1
          ? [
              { slot: 0, team: 0, label: 'Equipo 1 · Titular' },
              { slot: 1, team: 1, label: 'Equipo 2 · Titular' }
            ]
          : [
              { slot: 0, team: 0, label: 'Equipo 1 · Delantero' },
              { slot: 2, team: 1, label: 'Equipo 2 · Delantero' },
              { slot: 1, team: 0, label: 'Equipo 1 · Zaguero' },
              { slot: 3, team: 1, label: 'Equipo 2 · Zaguero' }
            ];

        this.ui.slotsGrid.innerHTML = '';
        slotDefs.forEach(def => {
          const occ = this.room.players.find(p => p.slot === def.slot);
          const card = document.createElement('div');
          card.className = 'lobby-slot' + (occ ? ' occupied' : ' empty') + (occ && occ.sid === this.mySid ? ' mine' : '');

          if (occ) {
            const badge = occ.isHost ? '👑 Host' : (occ.ready ? '✅ Listo' : '⏳ Esperando');
            card.innerHTML = `
              <div class="slot-role">${def.label}</div>
              <div class="slot-player">${this.escapeHtml(occ.name)}${occ.sid === this.mySid ? ' (Tú)' : ''}</div>
              <div class="slot-status ${occ.ready || occ.isHost ? 'ok' : ''}">${badge}</div>
            `;
          } else {
            card.innerHTML = `
              <div class="slot-role">${def.label}</div>
              <div class="slot-player bot">🤖 BOT IA (relleno auto)</div>
              <button type="button" class="slot-join-btn">+ Moverme aquí</button>
            `;
            card.querySelector('.slot-join-btn').addEventListener('click', () => {
              this.socket?.emit('select_slot', { slot: def.slot });
            });
          }
          this.ui.slotsGrid.appendChild(card);
        });
      }

      // Botones Listo / Iniciar
      const me = this.room.players.find(p => p.sid === this.mySid);
      if (this.ui.readyBtn) {
        if (this.isHost) {
          this.ui.readyBtn.classList.add('hidden');
        } else {
          this.ui.readyBtn.classList.remove('hidden');
          const isReady = me && me.ready;
          this.ui.readyBtn.textContent = isReady ? '✅ LISTO (Cancelar)' : 'MARCAR LISTO';
          this.ui.readyBtn.classList.toggle('is-ready', !!isReady);
        }
      }

      if (this.ui.startBtn) {
        if (this.isHost) {
          this.ui.startBtn.classList.remove('hidden');
          const allReady = this.room.players.every(p => p.isHost || p.ready);
          this.ui.startBtn.textContent = allReady ? '▶ INICIAR PARTIDO ONLINE' : '⏳ ESPERANDO A QUE ESTÉN LISTOS...';
        } else {
          this.ui.startBtn.classList.add('hidden');
        }
      }
    }

    slotToTeam(slot, mode) {
      if (slot < 0) return -1;
      if (mode === '1v1') return slot === 0 ? 0 : 1;
      return slot <= 1 ? 0 : 1;
    }

    escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));
    }

    updateOnlineHudBadge() {
      if (!this.ui.hudOnlineBadge) return;
      if (!this.active || !this.room) {
        this.ui.hudOnlineBadge.classList.add('hidden');
        return;
      }
      this.ui.hudOnlineBadge.classList.remove('hidden');
      const role = this.isHost ? 'HOST' : `${this.pingMs}ms`;
      this.ui.hudOnlineBadge.textContent = `🌐 ${this.room.code} · ${role}`;
    }

    // =========================================================================
    // INICIO Y GESTIÓN DEL PARTIDO ONLINE
    // =========================================================================
    startOnlineMatchClient() {
      const g = this.game;
      const st = this.room.settings;

      if (st.devUnlocked && !g.devSquadUnlocked) {
        g.unlockDevSquad();
      }

      // Aplicar reglas de la sala al motor original
      g.settings.mode = st.mode === '1v1' ? '1v1' : '1p';
      g.settings.targetPoints = st.targetPoints;
      g.settings.difficulty = st.difficulty;
      g.settings.schools = [st.schools[0], st.schools[1]];
      if (st.starter1v1) g.settings.starter1v1 = [...st.starter1v1];
      if (st.devPair) g.settings.devPair = [ [...st.devPair[0]], [...st.devPair[1]] ];
      if (st.devSolo) g.settings.devSolo = [...st.devSolo];

      this.active = true;
      this.inLobby = false;
      this.remoteInputs = {};
      this.pendingEvents = [];
      this.clientTarget = null;
      this.snapshotAccum = 0;

      // Ocultar overlays y arrancar partido
      this.ui.overlay?.classList.add('hidden');
      g.startMatch();

      this.applyOnlineControlMapping();
      this.updateOnlineHudBadge();

      // Etiqueta HUD clara para modo online
      const modeLabel = st.mode === '1v1' ? 'ONLINE 1v1' : 'ONLINE 2v2';
      g.ui.hudModeLabel.textContent = `${modeLabel} · SALA ${this.room.code}`;
      g.ui.hudControlsCorner.innerHTML =
        '<span class="hl">ONLINE:</span> <kbd>A</kbd><kbd>D</kbd> Mover · <kbd>Espacio</kbd>/<kbd>W</kbd> Saltar · <kbd>Clic Izq</kbd> Recibir / Rematar · <kbd>Clic Der</kbd> Colocar · <kbd>F</kbd> Finta · <kbd>Shift</kbd> Plancha';

      if (g.ui.hudAutoSwitchBtn) g.ui.hudAutoSwitchBtn.classList.add('hidden');
    }

    applyOnlineControlMapping() {
      const g = this.game;
      if (!this.room) return;
      const occupiedSlots = new Map();
      this.room.players.forEach(p => occupiedSlots.set(p.slot, p));

      g.players.forEach(p => {
        const humanMeta = occupiedSlots.get(p.id);
        if (humanMeta) {
          p.isHuman = true;
          p.controlSlot = p.id;
          p.onlineName = humanMeta.name;
          p.isLocalPlayer = humanMeta.sid === this.mySid;
        } else {
          p.isHuman = false;
          p.controlSlot = -1;
          p.onlineName = null;
          p.isLocalPlayer = false;
        }
      });

      // Para que la flecha amarilla de control en drawPlayer apunte siempre al jugador local
      g.humanControlIds = [this.mySlot, -1];
    }

    // =========================================================================
    // HOOKS NO INVASIVOS SOBRE VolleyballGame
    // =========================================================================
    hookGameMethods() {
      const g = this.game;
      const self = this;

      // 1. Interceptar sonidos en Host para retransmitirlos a los clientes
      const soundMethods = [
        'playBump', 'playSet', 'playSpike', 'playDive',
        'playFloorBounce', 'playSqueak', 'playNet',
        'playWhistle', 'playPointChime', 'playVictory'
      ];
      soundMethods.forEach(fnName => {
        const orig = g.sound[fnName].bind(g.sound);
        g.sound[fnName] = (...args) => {
          orig(...args);
          if (self.active && self.isHost) {
            self.queueEvent('sound', [fnName, args]);
          }
        };
      });

      // 2. Interceptar FX visuales clave en Host
      const origFloatText = g.addFloatText.bind(g);
      g.addFloatText = (text, x, y, color, size, priority) => {
        origFloatText(text, x, y, color, size, priority);
        if (self.active && self.isHost) {
          self.queueEvent('floatText', [text, Math.round(x), Math.round(y), color, size, priority]);
        }
      };

      const origParticles = g.spawnImpactParticles.bind(g);
      g.spawnImpactParticles = (x, y, color, count, speed) => {
        origParticles(x, y, color, count, speed);
        if (self.active && self.isHost) {
          self.queueEvent('particles', [Math.round(x), Math.round(y), color, count, speed]);
        }
      };

      const origShake = g.triggerShake.bind(g);
      g.triggerShake = (mag, dx, dy) => {
        origShake(mag, dx, dy);
        if (self.active && self.isHost) {
          self.queueEvent('shake', [mag, dx, dy]);
        }
      };

      // 3. Evitar que setupServe sobreescriba el mapeo de humanos en online
      const origSetupServe = g.setupServe.bind(g);
      g.setupServe = (team, silent = false) => {
        origSetupServe(team, silent);
        if (self.active) {
          self.applyOnlineControlMapping();
          if (g.phase === 'serve') {
            const srv = g.getServerPlayer();
            if (srv && srv.id === self.mySlot) {
              g.ui.hudHint.textContent = g.serveTossed
                ? 'Clic Izq en zona VERDE para golpear · Espacio para saque en salto'
                : 'TU SAQUE · Clic Izq (Flotado) o Espacio/W (Saque en Salto)';
              g.ui.hudHint.classList.add('visible');
            } else {
              g.ui.hudHint.classList.remove('visible');
            }
          }
        }
      };

      // 4. Deshabilitar auto-switch automático en 2v2 online cuando hay 2 humanos en el mismo equipo
      const origUpdateAutoSwitch = g.updateDynamicHumanSwitch.bind(g);
      g.updateDynamicHumanSwitch = (dt) => {
        if (self.active) return; // En online cada jugador controla su personaje asignado limpiamente
        origUpdateAutoSwitch(dt);
      };

      const origTriggerAutoSwitch = g.triggerAutoSwitchOnTouch.bind(g);
      g.triggerAutoSwitchOnTouch = (player) => {
        if (self.active) return;
        origTriggerAutoSwitch(player);
      };

      // 5. Lectura de inputs en online (Host lee local para su slot + remoteInputs para otros slots)
      const origReadHumanInput = g.readHumanInput.bind(g);
      g.readHumanInput = (slot) => {
        if (!self.active) return origReadHumanInput(slot);

        if (slot === self.mySlot) {
          const inp = origReadHumanInput(0);
          inp.mx = g.mouse.x;
          inp.my = g.mouse.y;
          return inp;
        }

        const remote = self.remoteInputs[slot];
        if (!remote) return self.emptyInput();
        const copy = { ...remote };
        // Consumir bordes ya procesados en este frame
        remote.jump = false;
        remote.primary = false;
        remote.set = false;
        remote.tip = false;
        remote.explicitBumpKey = false;
        remote.dive = false;
        remote.switchPlayer = false;
        return copy;
      };

      // 6. Usar las coordenadas del ratón del jugador correspondiente en executeServeHit y applyBallHit
      const origExecServe = g.executeServeHit.bind(g);
      g.executeServeHit = (server, input) => {
        if (self.active && self.isHost && input && typeof input.mx === 'number' && server.id !== self.mySlot) {
          const savedX = g.mouse.x, savedY = g.mouse.y;
          g.mouse.x = input.mx;
          g.mouse.y = input.my;
          origExecServe(server, input);
          g.mouse.x = savedX;
          g.mouse.y = savedY;
          return;
        }
        origExecServe(server, input);
      };

      const origApplyBallHit = g.applyBallHit.bind(g);
      g.applyBallHit = (p, kind, input = null) => {
        if (self.active && self.isHost && input && typeof input.mx === 'number' && p.id !== self.mySlot) {
          const savedX = g.mouse.x, savedY = g.mouse.y;
          g.mouse.x = input.mx;
          g.mouse.y = input.my;
          origApplyBallHit(p, kind, input);
          g.mouse.x = savedX;
          g.mouse.y = savedY;
          return;
        }
        origApplyBallHit(p, kind, input);
      };

      // 7. Pausa en online: no congela a los demás, solo abre menú local para salir
      const origTogglePause = g.togglePause.bind(g);
      g.togglePause = () => {
        if (!self.active) return origTogglePause();
        // En online mostramos el overlay de pausa sin detener la simulación de red
        const hidden = g.ui.pauseOverlay.classList.contains('hidden');
        g.ui.pauseOverlay.classList.toggle('hidden', !hidden);
      };

      // 8. Botones de Revancha y Menú al final del set
      if (this.ui.rematchBtn) {
        const clone = this.ui.rematchBtn.cloneNode(true);
        this.ui.rematchBtn.parentNode.replaceChild(clone, this.ui.rematchBtn);
        this.ui.rematchBtn = clone;
        clone.addEventListener('click', () => {
          if (self.active) {
            if (self.isHost) self.socket?.emit('rematch_online');
            else self.showNotice('Esperando a que el anfitrión inicie la revancha...');
          } else {
            g.startMatch();
          }
        });
      }

      const origReturnToMenu = g.returnToMenu.bind(g);
      g.returnToMenu = () => {
        if (self.active) {
          if (self.isHost) {
            self.socket?.emit('return_to_lobby');
          } else {
            self.socket?.emit('leave_room_online');
            self.resetOnlineState();
            origReturnToMenu();
          }
          return;
        }
        origReturnToMenu();
      };

      // 9. Loop principal fixedUpdate:
      //    - Host: ejecuta simulación original y envía snapshots a 30 Hz
      //    - Cliente: captura inputs locales, los envía al Host e interpola el estado recibido
      const origFixedUpdate = g.fixedUpdate.bind(g);
      g.fixedUpdate = (dt) => {
        if (!self.active) {
          origFixedUpdate(dt);
          return;
        }

        if (self.isHost) {
          origFixedUpdate(dt);
          self.snapshotAccum += dt;
          if (self.snapshotAccum >= 1 / 30) {
            self.snapshotAccum = 0;
            self.broadcastHostSnapshot();
          }
        } else {
          self.clientFixedUpdate(dt);
        }
      };

      // 10. Etiquetas de jugador en canvas (mostrar nombre online en vez de solo #)
      const origDrawPlayer = g.drawPlayer.bind(g);
      g.drawPlayer = (ctx, p) => {
        if (self.active) {
          // Solo mostrar la flecha de jugador local para el slot propio (y nombre de amigos arriba)
          const savedHuman = p.isHuman;
          const savedSlot = p.controlSlot;
          const savedName = p.name;
          if (p.id === self.mySlot) {
            p.isHuman = true;
            p.controlSlot = 0;
            if (p.onlineName) p.name = p.onlineName;
          } else if (p.onlineName) {
            p.isHuman = true;
            p.controlSlot = 1;
            p.name = p.onlineName;
          } else {
            p.isHuman = false;
            p.controlSlot = -1;
          }
          origDrawPlayer(ctx, p);
          p.isHuman = savedHuman;
          p.controlSlot = savedSlot;
          p.name = savedName;
          return;
        }
        origDrawPlayer(ctx, p);
      };
    }

    // =========================================================================
    // HOST: CONSTRUCCIÓN Y ENVÍO DE SNAPSHOTS (30 Hz)
    // =========================================================================
    queueEvent(type, payload) {
      if (this.pendingEvents.length < 30) {
        this.pendingEvents.push([type, payload]);
      }
    }

    broadcastHostSnapshot() {
      if (!this.socket || !this.active || !this.isHost) return;
      const g = this.game;
      const b = g.ball;

      const snap = {
        ph: g.phase,
        sc: [g.scores[0], g.scores[1]],
        sv: g.servingTeam,
        si: [g.serverIndex[0], g.serverIndex[1]],
        tc: [g.touches[0], g.touches[1]],
        st: g.serveTossed ? 1 : 0,
        sb: g.serveBarActive ? 1 : 0,
        sp: Math.round(g.servePower * 1000) / 1000,
        ce: Math.round(g.crowdExcitement * 100) / 100,
        lw: g.lastPointWinner,
        bf: g.boardFlashTimer > 0 ? g.boardFlashText : '',
        bt: Math.round(g.boardFlashTimer * 100) / 100,
        nv: Math.round(g.net.tapeVib * 10) / 10,
        np: g.net.points.map(pt => Math.round(pt.dx * 10) / 10),
        b: [
          Math.round(b.x * 10) / 10,
          Math.round(b.y * 10) / 10,
          Math.round(b.vx),
          Math.round(b.vy),
          Math.round(b.spin * 10) / 10,
          Math.round(b.angle * 100) / 100,
          b.inPlay ? 1 : 0,
          b.isServeBall ? 1 : 0,
          b.isSpike ? 1 : 0,
          b.isSuperSpike ? 1 : 0,
          b.isFireSpike ? 1 : 0,
          b.lastTeamTouch
        ],
        p: g.players.map(pl => [
          pl.id,
          Math.round(pl.x * 10) / 10,
          Math.round(pl.y * 10) / 10,
          Math.round(pl.vx),
          Math.round(pl.vy),
          pl.facing,
          pl.onGround ? 1 : 0,
          pl.state,
          Math.round(pl.swingTimer * 100) / 100,
          Math.round(pl.blockTimer * 100) / 100,
          Math.round(pl.diveTimer * 100) / 100,
          pl.diveDir,
          Math.round(pl.diveCooldown * 100) / 100,
          Math.round(pl.runCycle * 100) / 100,
          Math.round(pl.lean * 100) / 100,
          Math.round(pl.timeSinceApex * 100) / 100
        ]),
        st0: g.phase === 'matchEnd' ? g.stats : null,
        ev: this.pendingEvents
      };

      this.pendingEvents = [];
      this.socket.emit('host_state', snap);
    }

    // =========================================================================
    // CLIENTE: ENVÍO DE INPUTS E INTERPOLACIÓN SUAVE (60 FPS)
    // =========================================================================
    receiveSnapshot(snap) {
      const g = this.game;
      const prevPhase = g.phase;
      this.clientTarget = snap;
      this.lastSnapshotTime = performance.now();

      g.phase = snap.ph;
      g.scores[0] = snap.sc[0];
      g.scores[1] = snap.sc[1];
      g.servingTeam = snap.sv;
      g.serverIndex[0] = snap.si[0];
      g.serverIndex[1] = snap.si[1];
      g.touches[0] = snap.tc[0];
      g.touches[1] = snap.tc[1];
      g.serveTossed = !!snap.st;
      g.serveBarActive = !!snap.sb;
      g.servePower = snap.sp;
      g.crowdExcitement = snap.ce;
      g.lastPointWinner = snap.lw;
      g.boardFlashText = snap.bf;
      g.boardFlashTimer = snap.bt;
      g.net.tapeVib = snap.nv;
      if (snap.np && snap.np.length === g.net.points.length) {
        for (let i = 0; i < snap.np.length; i++) g.net.points[i].dx = snap.np[i];
      }

      // Actualizar HUD y pista de saque
      g.updateHud();
      if (g.phase === 'serve') {
        const srv = g.getServerPlayer();
        if (srv && srv.id === this.mySlot) {
          g.ui.hudHint.textContent = g.serveTossed
            ? 'Clic Izq en zona VERDE para golpear · Espacio para saque en salto'
            : 'TU SAQUE · Clic Izq (Flotado) o Espacio/W (Saque en Salto)';
          g.ui.hudHint.classList.add('visible');
        } else {
          g.ui.hudHint.classList.remove('visible');
        }
      } else {
        g.ui.hudHint.classList.remove('visible');
      }

      // Fin del set en cliente
      if (snap.ph === 'matchEnd' && prevPhase !== 'matchEnd' && snap.st0) {
        g.stats = snap.st0;
        const winnerTeam = g.scores[0] > g.scores[1] ? 0 : 1;
        g.showMatchEnd(winnerTeam);
        if (this.ui.rematchBtn && !this.isHost) {
          this.ui.rematchBtn.textContent = 'Esperando al Host...';
        }
      }

      // Reproducir eventos de audio y FX enviados por el Host
      if (Array.isArray(snap.ev)) {
        for (let i = 0; i < snap.ev.length; i++) {
          const [type, payload] = snap.ev[i];
          if (type === 'sound') {
            const [fnName, args] = payload;
            if (typeof g.sound[fnName] === 'function') g.sound[fnName](...(args || []));
          } else if (type === 'floatText') {
            g.addFloatText(...payload);
          } else if (type === 'particles') {
            g.spawnImpactParticles(...payload);
          } else if (type === 'shake') {
            g.triggerShake(...payload);
          }
        }
      }
    }

    clientFixedUpdate(dt) {
      const g = this.game;

      // 1. Capturar inputs locales (siempre con controles de Jugador 1)
      const left = g.keys.has('KeyA') || g.keys.has('ArrowLeft') ? -1 : 0;
      const right = g.keys.has('KeyD') || g.keys.has('ArrowRight') ? 1 : 0;
      const e = this.pendingClientEdges;
      if (g.justPressed.has('Space') || g.justPressed.has('KeyW') || g.justPressed.has('ArrowUp')) e.jump = true;
      if (g.mouse.leftJustPressed || g.justPressed.has('KeyK') || g.justPressed.has('KeyJ')) e.primary = true;
      if (g.mouse.rightJustPressed) e.set = true;
      if (g.justPressed.has('KeyF')) e.tip = true;
      if (g.justPressed.has('KeyJ')) e.explicitBumpKey = true;
      if (g.justPressed.has('ShiftLeft') || g.justPressed.has('KeyL')) e.dive = true;

      this.inputSendAccum += dt;
      const hasEdge = e.jump || e.primary || e.set || e.tip || e.dive;
      if (hasEdge || this.inputSendAccum >= 1 / 30) {
        this.inputSendAccum = 0;
        this.socket?.emit('player_input', {
          move: left + right,
          jump: e.jump,
          jumpHeld: g.keys.has('Space') || g.keys.has('KeyW') || g.keys.has('ArrowUp'),
          primary: e.primary,
          set: e.set,
          tip: e.tip,
          explicitBumpKey: e.explicitBumpKey,
          holdBlock: g.keys.has('KeyE'),
          dive: e.dive,
          useMouseAim: g.mouse.inside,
          mx: Math.round(g.mouse.x),
          my: Math.round(g.mouse.y)
        });
        e.jump = e.primary = e.set = e.tip = e.explicitBumpKey = e.dive = false;
      }

      // 2. Actualizar animaciones locales de ambiente, partículas y textos flotantes
      g.crowdPhase += dt * (2.6 + g.crowdExcitement * 7.5);
      if (g.shakeTime > 0) {
        g.shakeTime = Math.max(0, g.shakeTime - dt);
        if (g.shakeTime <= 0) g.shakeMag = 0;
      }
      for (let i = g.particles.length - 1; i >= 0; i--) {
        const pt = g.particles[i];
        pt.vy += 680 * dt;
        pt.x += pt.vx * dt;
        pt.y += pt.vy * dt;
        pt.life -= dt;
        if (pt.life <= 0) g.particles.splice(i, 1);
      }
      for (let i = g.floatTexts.length - 1; i >= 0; i--) {
        const ft = g.floatTexts[i];
        ft.y -= 38 * dt;
        ft.life -= dt;
        if (ft.life <= 0) g.floatTexts.splice(i, 1);
      }
      for (let i = g.flashes.length - 1; i >= 0; i--) {
        const fl = g.flashes[i];
        fl.life -= dt;
        fl.r = fl.maxR * (1 - fl.life / fl.maxLife);
        if (fl.life <= 0) g.flashes.splice(i, 1);
      }

      // 3. Interpolación suave hacia el último snapshot del Host
      if (this.clientTarget) {
        const snap = this.clientTarget;
        const b = g.ball;
        const sb = snap.b;
        const lerpBall = 0.45;
        const distB = Math.hypot(sb[0] - b.x, sb[1] - b.y);
        if (distB > 180) {
          b.x = sb[0];
          b.y = sb[1];
          b.trail = [];
        } else {
          b.x += (sb[0] - b.x) * lerpBall;
          b.y += (sb[1] - b.y) * lerpBall;
        }
        b.vx = sb[2];
        b.vy = sb[3];
        b.spin = sb[4];
        b.angle = sb[5];
        b.inPlay = !!sb[6];
        b.isServeBall = !!sb[7];
        b.isSpike = !!sb[8];
        b.isSuperSpike = !!sb[9];
        b.isFireSpike = !!sb[10];
        b.lastTeamTouch = sb[11];
        b.pushTrail();

        const lerpPlayer = 0.42;
        for (let i = 0; i < snap.p.length; i++) {
          const sp = snap.p[i];
          const pl = g.players.find(x => x.id === sp[0]);
          if (!pl) continue;
          const distP = Math.hypot(sp[1] - pl.x, sp[2] - pl.y);
          if (distP > 160) {
            pl.x = sp[1];
            pl.y = sp[2];
          } else {
            pl.x += (sp[1] - pl.x) * lerpPlayer;
            pl.y += (sp[2] - pl.y) * lerpPlayer;
          }
          pl.vx = sp[3];
          pl.vy = sp[4];
          pl.facing = sp[5];
          pl.onGround = !!sp[6];
          pl.state = sp[7];
          pl.swingTimer = sp[8];
          pl.blockTimer = sp[9];
          pl.diveTimer = sp[10];
          pl.diveDir = sp[11];
          pl.diveCooldown = sp[12];
          pl.runCycle = sp[13];
          pl.lean = sp[14];
          pl.timeSinceApex = sp[15];
          pl.headbandWave += dt * 10;
        }
      }

      g.clearFrameInputs();
    }
  }

  // Inicializar automáticamente en cuanto exista window.__volleyballGame
  window.addEventListener('load', () => {
    const boot = () => {
      if (window.__volleyballGame && !window.__onlineMultiplayer) {
        window.__onlineMultiplayer = new OnlineMultiplayerManager(window.__volleyballGame);
      }
    };
    boot();
    setTimeout(boot, 50);
  });
})();
