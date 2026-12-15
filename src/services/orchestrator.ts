import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import {
  GameStateService,
  GameSession,
  LivePlayerState,
  SessionFailureReason,
  TauriGameState,
  localDeathState,
} from './game-state';
import { CameraReport, SignalingService, SignalMessage, PositionBroadcast } from './signaling';
import { AudioService } from './audio';
import { TrackingService, TrackingState } from './tracking';
import { disownAfterSec } from './tracking-helpers';
import { BlobScorer, ChampionClassifier } from './champion-classifier';
import { PlayerChampion, SkinAwareScorer, TeammateSkin, TemplateSet, loadBaseTemplates, loadTeamTemplates } from './skin-matcher';
import { CameraHearing } from './camera-hearing';
import {
  SPEAKING_LEVEL_REMOTE,
  SPEAKING_LEVEL_SELF,
  SpeakerEntry,
  SpeakingTracker,
  speakerLabel,
} from './speakers';
import { VolumeClient } from './volume-client';
import { getAllyProximity, getAppAudio, getAppAudioDevice, getCameraListen, getCameraOnly, getSharedReset } from './audio-prefs';
import { getForceTurnRelay } from './privacy';
import { DebugBundle } from './debug-bundle';
import { flushLogBuffer, isLoggingEnabled } from '../core/logging';
import { getStoredInputDeviceId, getStoredOutputDeviceId } from './devices';
import { ScreenRect } from '../core/map-calibration';
import {
  GameWindowInfoDto,
  decideGameRectUpdate,
  resolveGameRect,
  WARN_QUERY_FAILED,
} from '../core/game-window';
import { MapType, PeerState, Player, Position } from '../core/types';
import '../core/window-globals';
import { isStreamerMode } from '../core/streamer-detect';
import {
  Identity,
  identityEquals,
  presentIdentityFields,
  readIdentity,
} from '../core/identity';


function rectStr(r: ScreenRect): string {
  return r.width + 'x' + r.height + '@(' + r.x + ',' + r.y + ')';
}

/** Interval periods the orchestrator drives its three loops at, in ms. */
export interface OrchestratorTimings {
  gameStatePollMs: number;
  volumeTickMs: number;
  configPollMs: number;
  /** In-game death poll; defaults to 1000. See pollDeath. */
  deathPollMs?: number;
}

/**
 * Everything the orchestrator builds that reaches outside this process — the
 * Tauri commands behind game state and tracking, the microphone, the signaling
 * socket, the ONNX model — named so a test can substitute it.
 *
 * Factories rather than instances because a session builds its audio, tracking
 * and volume client fresh on every game start and drops them on game end; an
 * injected instance could not survive that.
 *
 * Every default below is the exact expression `startSession` used inline
 * before, so `new Orchestrator()` is unchanged for background.ts.
 */
export interface OrchestratorDeps {
  createGameState(): GameStateService;
  createSignaling(): SignalingService;
  createAudio(signaling: SignalingService, localName: string): AudioService;
  createTracking(gameRect: ScreenRect, mapType: MapType): TrackingService;
  /**
   * Resolves null when no scorer is available; tracking runs without one.
   * `teamChampionNames` is every champion on the local player's team (theirs
   * included), which the classifier uses to lower teammates' icons.
   */
  createClassifier(championName: string, teamChampionNames: string[]): Promise<BlobScorer | null>;
  /** Teammates' minimap icons for this game (skin-matcher.ts). Optional: with
   *  none, identification is the classifier's alone. */
  loadSkinTemplates?(team: TeammateSkin[], signal: AbortSignal): Promise<TemplateSet[]>;
  /** Every player's base minimap icon, for camera mode (camera-hearing.ts).
   *  Optional: with none, camera mode never engages and proximity is used. */
  loadBaseTemplates?(players: PlayerChampion[], signal: AbortSignal): Promise<TemplateSet[]>;
  createVolumeClient(): VolumeClient;
  timings: OrchestratorTimings;
}

export function defaultDeps(): OrchestratorDeps {
  return {
    createGameState: () => new GameStateService(),
    createSignaling: () => new SignalingService(),
    createAudio: (signaling, localName) => new AudioService(signaling, localName),
    createTracking: (gameRect, mapType) => new TrackingService(gameRect, mapType),
    createClassifier: async (championName, teamChampionNames) => {
      const classifier = new ChampionClassifier();
      await classifier.load(
        '../models/champion_classifier.onnx',
        '../models/champion_labels.json',
        championName,
        teamChampionNames,
      );
      return classifier;
    },
    createVolumeClient: () => new VolumeClient(),
    loadSkinTemplates: loadTeamTemplates,
    loadBaseTemplates,
    // The volume tick is 10 Hz because GainNode smoothing turns those steps
    // into a ramp; the other two are housekeeping.
    timings: { gameStatePollMs: 3000, volumeTickMs: 100, configPollMs: 5000 },
  };
}

/** Panel status while the session runs listening only. */
export const STATUS_MIC_BLOCKED =
  'Microphone blocked — listening only. Check the system microphone privacy settings';

/**
 * A shared RESET is acted on at most once per this long. The server already
 * holds each room to one per 15s; this holds a server that does not.
 */
export const SHARED_RESET_RECEIVE_MS = 15_000;

/** How long the panel says who asked us to rescan. */
const SHARED_RESET_NOTICE_MS = 4_000;

/**
 * While the tracker has lost us, how long teammates go on being scored from
 * where we were last seen (ally proximity on) before they are all back at
 * full volume. The server holds a lost teammate to the same window
 * (LOST_ALLY_ANCHOR_MS in server/src/volumes.ts).
 */
export const LOST_ALLY_ANCHOR_MS = 20_000;

export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private gameState: GameStateService;
  private signaling: SignalingService;
  private audio: AudioService | null = null;
  private tracking: TrackingService | null = null;
  private volumeClient: VolumeClient | null = null;
  private session: GameSession | null = null;

  private localSummonerName = '';
  /** Local player's Riot ID as League spelled it this game, read once. */
  private localIdentity: Identity | null = null;
  /** Roster identities, resolved once per session — handlePeerPosition runs on
   *  every incoming position broadcast. */
  private rosterIdentities: { player: Player; identity: Identity }[] = [];
  /** Why the last session attempt was refused, throttled for the 3s poll. */
  private lastSessionFailure:
    { sig: string; reason: SessionFailureReason; detail: string; at: number } | null = null;
  private peerStates: Map<string, PeerState> = new Map();
  // The "who is speaking" overlay (speakers window, top-left of the game).
  private speaking = new SpeakingTracker();
  /** Each player's round champion icon, by roster id (`p<index>`). */
  private cameraIconUrls = new Map<string, string>();
  private lastSpeakersKey = '';
  private volumeTickId: number | null = null;
  // Fires at the respawn time League gave us when we died — see applyDeathState.
  private respawnTimerId: ReturnType<typeof setTimeout> | null = null;
  private deathPollId: number | null = null;
  private deathPollRunning = false;
  // When a scheduled respawn last fired, so a poll that read the roster a moment
  // before League flipped isDead does not kill us again.
  private respawnedAtMs = 0;
  private configPollId: number | null = null;
  /** Cancels this game's teammate icon downloads when it ends. */
  private skinIconsAbort: AbortController | null = null;
  /** Camera mode for this game, once every player's icon is in (or null). */
  private cameraHearing: CameraHearing | null = null;
  /** Peer name -> camera-mode player id ('p' + roster index), resolved once. */
  private cameraIds: Map<string, string | null> = new Map();
  /** What camera mode last played, for logging changes. */
  private lastCameraHeard = '';
  private lastCameraDead = '';
  private lastCameraStatusMs = 0;
  private gameStatePollId: number | null = null;
  private positionTickRunning = false;
  private sessionActive = false;
  private lastOverlayRepositionTime = 0;
  private lastOverlayBounds: { x: number; y: number; w: number; h: number } | null = null;
  private lastLoggedPosition: { x: number; y: number } | null = null;
  private lastMinimapScale: number | null = null;
  private lastGameState: TauriGameState | null = null;
  /** True once we have told the server our position is stale, so the message
   *  goes out on the transition rather than at the tick rate. */
  private coordsDisowned = false;
  // The last-seen position the disown told the server about, if any.
  private disownedWith: Position | null = null;
  // The last-seen position teammates are being scored from while lost, for
  // logging when that starts and stops.
  private lostAnchor: { x: number; y: number } | null = null;
  private gameStatePollRunning = false;
  private geometryPollRunning = false;
  /** Panel-facing reason the capture geometry may be wrong, or null. */
  private geometryWarning: string | null = null;
  /** Last moved-window rect we logged, so a permanent move isn't logged every poll. */
  private loggedMovedRect: string | null = null;

  // User mute prefs survive across session start/end so the panel's MIC / VOL
  // buttons stay sticky when toggled outside a game (audio is null between
  // games). On session start these get pushed into the new AudioService.
  private selfMutedPref = false;
  private muteAllPref = false;

  // Shared RESET: when one from another player was last acted on, and what
  // the panel says about it until when.
  private lastRemoteResetMs = -Infinity;
  private remoteReset: { from: string | null; untilMs: number } | null = null;

  constructor(deps: Partial<OrchestratorDeps> = {}) {
    this.deps = { ...defaultDeps(), ...deps };
    this.gameState = this.deps.createGameState();
    this.signaling = this.deps.createSignaling();
    this.signaling.setOnRemoteReset((from) => this.handleRemoteReset(from));
  }

  start(): void {
    console.log('[LoLProxChat] Orchestrator.start() called');

    // Poll Tauri backend for game state (3s by default — see defaultDeps)
    this.gameStatePollId = window.setInterval(
      () => this.pollGameState(),
      this.deps.timings.gameStatePollMs,
    ) as unknown as number;

    // Also poll immediately on start
    this.pollGameState();
  }

  /**
   * Counterpart to start(): drop the game-state poll and tear down any live
   * session. The app itself never stops short of process exit, so this exists
   * for anything that owns an orchestrator with a shorter life than the
   * process — today that is the session e2e suite, which would otherwise leave
   * a poll running against a server it has already shut down.
   */
  stop(): void {
    if (this.gameStatePollId !== null) {
      clearInterval(this.gameStatePollId);
      this.gameStatePollId = null;
    }
    if (this.session) this.endSession();
  }

  private async pollGameState(): Promise<void> {
    // The LCU round-trip can outrun the 3s timer on a busy machine; overlapping
    // polls race startSession and endSession against each other.
    if (this.gameStatePollRunning) return;
    this.gameStatePollRunning = true;
    try {
      const state: TauriGameState = await this.gameState.pollGameState();
      this.lastGameState = state;

      if (!state.isLeagueRunning) {
        if (this.session) {
          console.log('[LoLProxChat] LoL closed, ending session');
          this.endSession();
        }
        this.clearSessionAttemptState();
        // Fire an overlay refresh so the empty-state text reflects "Waiting for LoL"
        this.broadcastOverlayState();
        return;
      }

      if (state.isInGame && !this.session) {
        // Game is in progress but we don't have a session yet — try to get live client data
        await this.pollForLiveClientData();
      }

      // Once the 1s death poll is running it is the only source of death state.
      // Two unordered sources could apply a reading from before the death after
      // one from after it — "alive" landing late would respawn us mid-death and
      // lose the body for the rest of the timer.
      if (this.session && this.deathPollId === null) {
        this.applyDeathState(localDeathState(state.players, this.session.localPlayer));
        this.applyCameraDeaths(state.players);
      }

      if (!state.isInGame) {
        // A refused attempt never creates `this.session`, so endSession() below
        // can never clear the refusal — it would otherwise follow the user
        // through the post-game client, the next lobby and champ select.
        this.clearSessionAttemptState();
      }

      if (!state.isInGame && this.session) {
        console.log('[LoLProxChat] Game ended (phase: ' + state.gameFlowPhase + ')');
        this.endSession();
      }

      this.retryBlockedMicrophone();
      this.ensureDebugBundle();

      // Refresh overlay even between sessions so lifecycle text stays current
      if (!this.session) {
        this.broadcastOverlayState();
      }
    } catch (e) {
      console.error('[LoLProxChat] pollGameState failed:', e);
    } finally {
      this.gameStatePollRunning = false;
    }
  }

  private debugBundle: DebugBundle | null = null;
  private bundleChain: Promise<void> = Promise.resolve();

  private bundleStarting = false;
  private bundleFailedFor: GameSession | null = null;

  /**
   * Start this game's debug zip if Debug is on and none is running. Called at
   * session start and from the 3 s poll, so turning Debug on mid-game starts
   * one too (Debug always starts off at launch, and testers turn it on late).
   */
  private ensureDebugBundle(): void {
    const session = this.session;
    if (!session || this.debugBundle || this.bundleStarting || !isLoggingEnabled()) return;
    if (this.bundleFailedFor === session) return;  // one attempt per game, not one per poll
    this.bundleStarting = true;
    const roomId = session.roomId;
    this.bundleChain = this.bundleChain.then(async () => {
      const bundle = await DebugBundle.start(roomId);
      this.bundleStarting = false;
      if (!bundle) this.bundleFailedFor = session;
      if (this.session === session) {
        this.debugBundle = bundle;
        if (bundle) this.tracking?.setDebugSink?.(bundle);
      }
    });
  }

  private lastMicRetryAt = 0;
  private static readonly MIC_RETRY_MS = 10_000;

  /** While listening only, try the microphone again — the player may have
   *  just flipped Windows' privacy switch or plugged a headset in. */
  private retryBlockedMicrophone(): void {
    const audio = this.audio;
    if (!this.sessionActive || !audio || !audio.getMicError?.()) return;
    const now = Date.now();
    if (now - this.lastMicRetryAt < Orchestrator.MIC_RETRY_MS) return;
    this.lastMicRetryAt = now;
    void Promise.resolve(audio.applyInputDevice(null)).then(() => {
      if (this.audio === audio && !audio.getMicError()) {
        console.log('[LoLProxChat] Microphone available — no longer listening only');
        this.broadcastOverlayState();
      }
    });
  }

  private async pollForLiveClientData(): Promise<void> {
    if (this.session) return;

    try {
      // Fetch live client data directly from League's local API via Tauri
      const lcd = await this.gameState.pollLiveClientData();
      if (lcd) {
        this.processLiveClientData(lcd);
      }
    } catch (e) {
      console.error('[LoLProxChat] pollForLiveClientData failed:', e);
    }
  }

  private processLiveClientData(lcd: any): void {
    if (this.session) return;

    try {
      let active: any = null;
      if (lcd.activePlayer) {
        active = typeof lcd.activePlayer === 'string'
          ? JSON.parse(lcd.activePlayer)
          : lcd.activePlayer;
        if (!this.localIdentity) {
          // Every identity field League has ever used is read here, not just
          // riotId/summonerName: when a patch moves the spelling, collapsing to
          // one field yields '' and every diagnostic below becomes unreachable.
          this.localIdentity = readIdentity(active);
          if (this.localIdentity) {
            console.log('[LoLProxChat] Local summoner: ' + this.localIdentity.display +
              ' (key=' + this.localIdentity.key + ')');
          }
        }
      }

      if (!lcd.allPlayers) return;

      const playersData = typeof lcd.allPlayers === 'string'
        ? JSON.parse(lcd.allPlayers)
        : lcd.allPlayers;
      const players = this.gameState.parsePlayerList({ players: playersData });
      console.log('[LoLProxChat] Parsed players:', players.length);

      if (!this.localIdentity) {
        this.reportSessionFailure('identity-unreadable',
          'activePlayer carried no usable name; identity fields present=[' +
          presentIdentityFields(active).join(',') + '] keys=[' +
          (active && typeof active === 'object' ? Object.keys(active).join(',') : '') + ']');
        return;
      }

      const gameData = lcd.gameData
        ? (typeof lcd.gameData === 'string' ? JSON.parse(lcd.gameData) : lcd.gameData)
        : null;

      const result = this.gameState.createSession(players, this.localIdentity, gameData);
      if (!result.ok) {
        this.reportSessionFailure(result.reason, result.detail);
        return;
      }

      const session = result.session;
      this.lastSessionFailure = null;
      // The wire name stays the most qualified spelling League gave us — the
      // full Riot ID where there is one. Peers resolve it against their own
      // roster through identityEquals, so it does not have to match the
      // roster's spelling, and keeping the tag is what makes the name globally
      // unique for the server's one-entry-per-name rule.
      this.localSummonerName = this.localIdentity.display;
      if (this.localSummonerName !== session.localPlayer.summonerName) {
        console.log('[LoLProxChat] activePlayer and allPlayers spell this player' +
          ' differently: "' + this.localSummonerName + '" vs "' +
          session.localPlayer.summonerName + '"');
      }
      this.rosterIdentities = session.allPlayers.flatMap((player) => {
        const identity = readIdentity(player);
        return identity ? [{ player, identity }] : [];
      });
      this.session = session;
      console.log('[LoLProxChat] Session created! Room:', session.roomId);
      this.startSession(session);
    } catch (e) {
      console.error('[LoLProxChat] Failed to process live client data:', e);
    }
  }

  /**
   * Record and log why no session was created. The 3s poll retries forever, so
   * an unthrottled line here would be the rolling log file's whole content.
   */
  private reportSessionFailure(reason: SessionFailureReason, detail: string): void {
    const sig = reason + '|' + detail;
    const now = Date.now();
    const previous = this.lastSessionFailure;
    const quiet = previous !== null && previous.sig === sig && now - previous.at < 30000;
    this.lastSessionFailure = { sig, reason, detail, at: quiet ? previous!.at : now };
    if (quiet) return;

    const line = '[LoLProxChat] Not joining proximity chat (' + reason + '): ' + detail;
    if (reason === 'streamer-mode') console.warn(line);
    else console.error(line);
  }

  private sessionFailureText(reason: SessionFailureReason): string {
    switch (reason) {
      case 'identity-unreadable':
        return "Couldn't read your Riot ID from League — see log";
      case 'identity-unmatched':
        return "Couldn't match your Riot ID to the player list — see log";
      case 'streamer-mode':
        return 'Streamer mode detected — not joining proximity chat';
    }
  }

  /** Reset everything a refused session attempt left behind. */
  private clearSessionAttemptState(): void {
    this.lastSessionFailure = null;
    this.localIdentity = null;
  }

  private async startSession(session: GameSession): Promise<void> {
    console.log('[LoLProxChat] Starting session: room=' + session.roomId + ' team=' + session.localPlayer.team);
    // None of these toggles reach the log any other way (the panel writes them
    // straight to storage), and the 2026-10-07 test could only infer that
    // everyone had both opt-ins on from how the volumes behaved.
    // A diagnostic must never be what stops a session, storage or no storage.
    try {
      console.log('[LoLProxChat] Settings: cameraMode=' + getCameraOnly() +
        ' allyProximity=' + getAllyProximity() +
        ' voiceOnCamera=' + getCameraListen() +
        ' sharedReset=' + getSharedReset() +
        ' hideIp=' + getForceTurnRelay() +
        ' inputDevice=' + (getStoredInputDeviceId() ? 'chosen' : 'default') +
        ' outputDevice=' + (getStoredOutputDeviceId() ? 'chosen' : 'default') +
        ' appAudio=' + getAppAudio() + (getAppAudio() ? ' appAudioDevice=' + (getAppAudioDevice() ? 'chosen' : 'default') : ''));
      this.lastAudioToggles = this.audioToggles();
    } catch (e) {
      console.warn('[LoLProxChat] Settings unreadable:', e);
    }

    // Debug on: this game's log lines and what the tracker saw go into one
    // zip named after the lobby (see debug-bundle.ts). Chained, so a quick
    // end-and-restart can never zip the new game with the old one's finish.
    this.ensureDebugBundle();

    // Initialize audio (mic + WebRTC)
    this.audio = this.deps.createAudio(this.signaling, this.localSummonerName);
    try {
      await this.audio.initMicrophone();
    } catch (e) {
      console.error('[LoLProxChat] Audio init failed — aborting session:', e);
      this.audio = null;
      return;
    }
    // A blocked microphone used to abort the session here, leaving a player
    // who could not be heard unable to hear anyone either, behind a panel that
    // looked normal. Now the session goes on listening only, the panel says so,
    // and the microphone is retried until it opens.
    if (this.audio.getMicError?.()) {
      this.lastMicRetryAt = Date.now();
    } else {
      console.log('[LoLProxChat] Microphone initialized');
    }
    // Carry over the panel's settings and mute toggles from before/between sessions.
    if (Object.keys(this.audioSettings).length) this.audio.updateSettings?.(this.audioSettings as any);
    this.audio.setSelfMuted(this.selfMutedPref);
    this.audio.setMuteAll(this.muteAllPref);

    // Join signaling room. v0.3: team is sent so the server can do team-aware
    // proximity (allies always full volume; enemies fade out at vision range).
    // Older servers ignore the team field and fall back to team-blind behavior.
    // The shared RESET opt-in rides on the join, so it is set first.
    this.signaling.setSharedReset(getSharedReset());
    this.signaling.joinRoom(
      session.roomId,
      this.localSummonerName,
      session.localPlayer.team,
      (peer) => this.handlePeerPosition(peer),
      (signal) => this.handleSignal(signal),
      (name) => this.handlePeerLeave(name),
    );

    this.sessionActive = true;

    if (session.mapType === null) {
      // Unsupported map: keep voice, drop proximity. Tracking is never started,
      // so no coordinates leave this client and positionTick applies 1.0 to
      // everyone — which is both closer to Riot's line than broadcasting
      // Summoner's Rift-scaled coordinates for a map that isn't Summoner's
      // Rift, and better for the user than losing voice chat outright.
      console.warn('[LoLProxChat] ' + session.proximityDisabledReason);
      this.volumeTickId = this.startVolumeTick();
      this.broadcastOverlayState();
      return;
    }

    // Start tracking service
    try {
      // All capture geometry hangs off the League GAME window's client rect:
      // the minimap is anchored to that corner, which is the primary monitor's
      // corner only when League runs borderless at native resolution on the
      // primary display.
      //
      // No fabricated fallback if the query fails — set_capture_bounds and
      // capture_minimap travel the same channel, so a made-up rect would only
      // buy a wrong-pixels session instead of a legible error.
      const info = await invoke<GameWindowInfoDto>('get_game_window_info').catch((e) => {
        this.geometryWarning = WARN_QUERY_FAILED;
        throw new Error('get_game_window_info failed: ' + e);
      });
      const resolved = resolveGameRect(info);
      this.geometryWarning = resolved.warning;
      console.log('[LoLProxChat] Game geometry: source=' + resolved.source +
        ' rect=' + rectStr(resolved.rect) +
        ' matchedBy=' + (info.matchedBy ?? 'none') +
        ' title="' + (info.windowTitle ?? '') + '"' +
        ' process=' + (info.processName ?? 'unknown') +
        ' virtual=' + rectStr(info.virtualScreen) +
        ' primary=' + rectStr(info.primaryScreen) +
        (info.error ? ' error=' + info.error : ''));
      if (resolved.warning) console.warn('[LoLProxChat] ' + resolved.warning);

      // Note: League install dir is resolved Rust-side via the
      // read_league_config_file command (computes the path from the running
      // LeagueClient process or common defaults). The frontend no longer
      // handles the path directly — closing an arbitrary-file-read attack
      // surface that v0.1.30 and earlier had via read_text_file.

      this.placeSpeakers(resolved.rect);
      this.tracking = this.deps.createTracking(resolved.rect, session.mapType);
      this.tracking.loadChampionTemplate(session.localPlayer.championName);
      if (this.debugBundle) this.tracking.setDebugSink?.(this.debugBundle);

      // Set capture bounds in Tauri backend
      await this.tracking.initCaptureBounds();
      // The game may have ended while that was awaited.
      if (this.session !== session || !this.tracking) return;

      // Load champion classifier (async, non-blocking — tracking works without it)
      // and, alongside it, the minimap icons of the skins this team has on,
      // which sharpen its scores once both are in; see SkinAwareScorer.
      // Players are told apart by their place in the roster: summoner names can
      // be blank or repeated (streamer mode).
      const all = session.allPlayers;
      const mates = all.filter(p => p.team === session.localPlayer.team);
      const selfId = 'p' + all.indexOf(session.localPlayer);
      const scorer = new SkinAwareScorer(selfId, mates.map(p => 'p' + all.indexOf(p)));
      const tracking = this.tracking;
      this.deps.createClassifier(session.localPlayer.championName, mates.map(p => p.championName)).then((classifier) => {
        if (classifier && this.tracking === tracking) {
          scorer.setInner(classifier);
          tracking.setClassifier(scorer);
          console.log('[LoLProxChat] Champion classifier loaded');
        }
      }).catch(err => {
        console.warn('[LoLProxChat] Champion classifier failed to load (tracking continues without it):', err);
      });
      // Matched against each teammate's BASE icon, whatever skin League says
      // they wear: the minimap draws the base icon (2026-10-12 recordings:
      // Soraka skin 16, Syndra 54 and Volibear 29 all drawn as their base
      // icons). Matching the skin's own icon named the local player 0 times a
      // minute there, and the tracker dropped its lock ~30 times a game.
      const team: TeammateSkin[] = mates.map(p =>
        ({ id: 'p' + all.indexOf(p), championName: p.championName, rawChampionName: p.rawChampionName, skinId: 0 }));
      if (this.deps.loadSkinTemplates && mates.length >= 2) {
        const iconsAbort = new AbortController();
        this.skinIconsAbort?.abort();
        this.skinIconsAbort = iconsAbort;
        this.deps.loadSkinTemplates(team, iconsAbort.signal).then((sets) => {
          if (this.tracking !== tracking) return;
          scorer.setTemplates(sets);
        }).catch(err => {
          if (iconsAbort.signal.aborted) return;
          console.warn('[LoLProxChat] Teammate icons failed to load (the classifier carries on alone):', err);
        });
      }

      // Camera mode: every player's base icon, so the icons inside the camera
      // box can be told apart. It takes over from proximity once they are in.
      if (this.deps.loadBaseTemplates) {
        const hearing = new CameraHearing();
        const cameraAbort = this.skinIconsAbort ?? new AbortController();
        this.skinIconsAbort = cameraAbort;
        const players: PlayerChampion[] = all.map(p =>
          ({ id: 'p' + all.indexOf(p), championName: p.championName, rawChampionName: p.rawChampionName }));
        this.deps.loadBaseTemplates(players, cameraAbort.signal).then((sets) => {
          if (this.tracking !== tracking) return;
          hearing.setPlayers(all.map((p) => {
            const id = 'p' + all.indexOf(p);
            return {
              id,
              side: p.team === session.localPlayer.team ? 'ally' as const : 'enemy' as const,
              self: p === session.localPlayer,
              vecs: sets.find(s => s.id === id)?.vecs ?? [],
              possesses: /viego/i.test(p.rawChampionName || p.championName),
            };
          }));
          this.cameraHearing = hearing;
          for (const s of sets) if (s.iconUrl) this.cameraIconUrls.set(s.id, s.iconUrl);
          const missing = all.filter(p => !sets.some(s => s.id === 'p' + all.indexOf(p))).map(p => p.championName);
          console.log('[Camera] Ready: icons for ' + sets.length + ' of ' + all.length + ' players' +
            (missing.length ? ' (missing: ' + missing.join(', ') + ')' : ''));
        }).catch(err => {
          if (cameraAbort.signal.aborted) return;
          console.warn('[Camera] Icons failed to load, proximity is used instead:', err);
        });
      }

      // Read minimap scale from League config and apply before starting tracking
      this.readMinimapScale((scale) => {
        if (scale !== null && this.tracking) {
          this.lastMinimapScale = scale;
          this.tracking.setMinimapScaleFromConfig(scale);
        }
      });

      this.tracking.start((_pos) => {
        // Fast overlay refresh at scan rate so position/debug visuals don't
        // wait for the 4 Hz positionTick. Volume + peer state still flow
        // through positionTick — broadcastOverlayState is read-only.
        this.broadcastOverlayState();
      }, 30);

      // Volume client speaks the v0.2 /compute-volumes shape — peer positions
      // come from server-side room state populated by `coords` WSS messages,
      // not from peer-to-peer data channels.
      this.volumeClient = this.deps.createVolumeClient();

      // Start volume computation tick (~10 Hz). GainNode setTargetAtTime
      // smoothing on the peer connections turns the discrete steps into a
      // continuous ramp; the tick rate just sets how often we refresh the
      // *target*, not how often the audio gain actually moves.
      this.volumeTickId = this.startVolumeTick();

      // Re-check the game window and game.cfg every few seconds
      this.configPollId = window.setInterval(
        () => this.pollGameGeometry(),
        this.deps.timings.configPollMs,
      ) as unknown as number;

      this.deathPollId = window.setInterval(
        () => this.pollDeath(),
        this.deps.timings.deathPollMs ?? 1000,
      ) as unknown as number;

    } catch (e) {
      console.error('[LoLProxChat] Tracking initialization failed:', e);
    }

    // Overlay is managed by Tauri window configuration — no manual window open needed
  }

  private startVolumeTick(): number {
    return window.setInterval(
      () => this.positionTick(),
      this.deps.timings.volumeTickMs,
    ) as unknown as number;
  }

  private async positionTick(): Promise<void> {
    if (this.positionTickRunning) return;
    if (!this.audio || !this.session) return;
    this.positionTickRunning = true;
    try {
      await this.positionTickInner();
      this.updateSpeakers();
    } finally {
      this.positionTickRunning = false;
    }
  }

  /** Puts the speaking overlay in the game's top-left corner (physical px). */
  private placeSpeakers(game: ScreenRect): void {
    invoke('position_speakers', { x: game.x + 16, y: game.y + 16 })
      .catch((e) => console.warn('[Speakers] position_speakers failed:', e));
  }

  /**
   * Who is speaking among the players we hear, and us: sent to the speakers
   * window whenever the list changes. Each row is the champion's icon and
   * "Summoner (Champion)".
   */
  private updateSpeakers(): void {
    if (!this.audio || !this.session) return;
    const levels = this.audio.getHeardVoiceLevels?.();
    if (!levels) return;
    levels.set('self', this.audio.getOwnVoiceLevel?.() ?? 0);
    const keys = this.speaking.update(levels,
      (key) => (key === 'self' ? SPEAKING_LEVEL_SELF : SPEAKING_LEVEL_REMOTE), performance.now());
    const local = this.session.localPlayer;
    const entries: SpeakerEntry[] = keys.flatMap((key): SpeakerEntry[] => {
      if (key === 'self') {
        const id = 'p' + this.session!.allPlayers.indexOf(local);
        return [{ key, label: speakerLabel(this.localSummonerName, local.championName),
          iconUrl: this.cameraIconUrls.get(id) ?? null, team: 'ally', self: true }];
      }
      const peer = this.peerStates.get(key);
      if (!peer) return [];
      const id = this.cameraIdFor(key);
      return [{ key, label: speakerLabel(key, peer.championName),
        iconUrl: (id && this.cameraIconUrls.get(id)) || null,
        team: peer.team === local.team ? 'ally' : 'enemy', self: false }];
    });
    const sendKey = JSON.stringify(entries);
    if (sendKey === this.lastSpeakersKey) return;
    this.lastSpeakersKey = sendKey;
    emit('speakers:update', { entries }).catch(() => { /* window not ready yet */ });
  }

  private async positionTickInner(): Promise<void> {
    if (!this.audio || !this.session) return;

    // Keep camera-viewport detection in step with the toggle. Set before the
    // early returns below so the 30 FPS tracking loop is already producing
    // camera positions by the time we need one, rather than a tick behind.
    this.tracking?.setCameraTracking(getCameraListen());
    // And the shared RESET opt-in with its toggle: told to the server only
    // when it changes.
    this.signaling.setSharedReset(getSharedReset());
    this.logAudioToggleChange();

    // Broadcast presence over signaling so peers can discover us.
    // Coordinates go separately via sendCoords() — kept off this message so
    // every peer doesn't see them, and so server-side staleness can be
    // computed against the actual position update time.
    this.signaling.broadcastPosition({
      summonerName: this.localSummonerName,
      championName: this.session.localPlayer.championName,
      team: this.session.localPlayer.team,
      isMuted: this.audio.isSelfMuted(),
      isDead: this.session.localPlayer.isDead ?? false,
    });

    // Proximity off (unsupported map): everyone in the room stays audible at
    // full volume and no coordinates are sent.
    if (!this.tracking || !this.volumeClient) {
      const flat: Record<string, number> = {};
      for (const name of this.peerStates.keys()) flat[name] = 1.0;
      this.audio.applyPeerVolumes(flat);
      this.broadcastOverlayState();
      return;
    }

    // Camera mode: who is inside the camera box, read off our own minimap;
    // no position of ours, no server. Proximity carries on until every
    // player's icon is in, and whenever the setting is off.
    const cameraOnly = getCameraOnly();
    this.tracking.setCameraHearing?.(cameraOnly ? this.cameraHearing : null);
    if (cameraOnly && this.cameraHearing?.hasPlayers()) {
      // Peers on proximity score us from coordinates; camera mode sends none,
      // and withdraws any sent before it engaged.
      this.disownCoords();
      this.applyCameraVolumes(this.cameraHearing);
      this.broadcastOverlayState();
      return;
    }

    // Before CV locks on (SCANNING), pass through all ally audio at full volume (fountain)
    if (this.tracking.getState() === TrackingState.SCANNING) {
      // If we ever had a lock, we are here because the tracker gave up on a
      // hold. It stopped believing its own extrapolation, so we have to stop
      // asking peers to believe it too — otherwise the server goes on serving
      // our last position for STALE_POSITION_MS after the tracker has already
      // written it off. No-op before the first lock, when there is nothing to
      // disown.
      this.disownCoords();
      await this.applyLostVolumes();
      this.broadcastOverlayState();
      return;
    }

    const position = this.tracking.getLastPosition();
    if (!position || (position.x === 0 && position.y === 0)) {
      // Dead with no body to keep (we died while scanning): a sighting the
      // server still holds for our teammates is withdrawn. No-op before the
      // first lock.
      this.disownCoords();
      await this.applyLostVolumes();
      this.broadcastOverlayState();
      return;
    }

    // The tracker has lost the player and is extrapolating. Say so, once, and
    // stop reporting.
    //
    // Simply going quiet is not enough: the server keeps serving the last
    // position it has for STALE_POSITION_MS, so the two silences compound into
    // several seconds during which peers are still scored against wherever we
    // were last seen. A recall is the case that makes this obvious — it is an
    // instant teleport the tracker cannot follow, so an enemy standing where
    // we recalled from goes on hearing us long after we are in base.
    //
    // How long we wait depends on WHY the tracker lost us — see
    // disownAfterSec(). A hold with no own-team icons anywhere on the minimap
    // is a capture failure, not a movement, and real logs showed those
    // recovering on their own within a few seconds while the disown cut the
    // player out of everyone's audio in the meantime.
    if (this.tracking.getHoldDurationSec() > disownAfterSec(this.tracking.getHoldReason())) {
      this.disownCoords();
      // Symmetric with the disown above. Telling the server to forget our
      // position stops cross-team peers hearing US; this stops us hearing
      // THEM, which needs saying separately because the volume pipeline is not
      // re-entered at all on this path. Returning without applying anything
      // used to freeze every peer at whatever gain they last had, so after a
      // recall a player went on hearing everyone they could hear from the lane
      // they had just left, for as long as the tracker stayed lost.
      await this.applyLostVolumes();
      this.broadcastOverlayState();
      return;
    }

    // "Voice on camera" (#36): while the user has it on, hear the map from
    // wherever they are looking as well as from their champion.
    //
    // The camera goes to the server alongside the champion position, and the
    // server reads ours from room state when it answers us, so we can only
    // listen from a camera we have published. It is one-way — peers are scored
    // at our champion, never at our camera — and a peer who has the setting
    // off publishes no camera, which makes ours count for nothing against
    // them. Publishing it IS the opt-in; there is no separate flag on the wire.
    //
    // When the rectangle isn't readable this frame we publish the champion
    // position as the camera rather than dropping the field, because dropping
    // it reads as "the user turned the setting off" and would flicker the
    // feature off for a frame. It also matches what the user experiences: an
    // unreadable frame already falls back to hearing from the champion.
    //
    // With the rectangle readable the whole box goes, not just its centre: the
    // server then hears through the camera exactly the champions inside it.
    const camera: CameraReport | null = getCameraListen()
      ? (this.tracking.getCameraView() ?? this.tracking.getCameraPosition() ?? position)
      : null;
    this.logCameraListen(getCameraListen() ? this.tracking.getCameraPosition() : null);

    // Push our latest XY to server-side room state. /compute-volumes reads
    // every peer's stored position from there — no more P2P blob exchange.
    // The enemy icons our minimap draws go with it on every report, camera or
    // not: the server keeps enemies we cannot see (brush, fog) out of our
    // audio, close or far.
    this.coordsDisowned = false;
    this.disownedWith = null;
    this.lostAnchor = null;
    this.signaling.sendCoords(position.x, position.y, /*stale*/ false, camera, undefined,
      this.tracking.getVisibleEnemies());

    // Log our position whenever it moves >500 game units so we can see the
    // coordinates we're broadcasting (useful for verifying CV accuracy).
    const moved = !this.lastLoggedPosition
      || Math.abs(position.x - this.lastLoggedPosition.x) > 500
      || Math.abs(position.y - this.lastLoggedPosition.y) > 500;
    if (moved) {
      this.lastLoggedPosition = { x: position.x, y: position.y };
      console.log('[LoLProxChat] My position: (' + Math.round(position.x) + ', ' + Math.round(position.y) + ')');
    }

    try {
      const result = await this.volumeClient.computeVolumes(
        position,
        this.session.roomId,
        this.localSummonerName,
        getAllyProximity(),
      );
      this.audio.applyPeerVolumes(result.peerVolumes);
    } catch (e) {
      console.error('[LoLProxChat] Volume computation failed:', e);
    }

    this.broadcastOverlayState();
  }

  /**
   * Camera mode's volumes: full for every peer whose icon is inside the camera
   * box, nothing for anyone else (omitted peers fade out). Logged when the set
   * changes, and every 5 s with what the minimap shows, so a test game's log
   * says who was heard and why.
   */
  private applyCameraVolumes(hearing: CameraHearing): void {
    const now = performance.now();
    const audible = hearing.audible(now);
    const vols: Record<string, number> = {};
    const heard: string[] = [];
    for (const name of this.peerStates.keys()) {
      const id = this.cameraIdFor(name);
      if (id && audible.has(id)) {
        vols[name] = 1.0;
        heard.push(name);
      }
    }
    this.audio?.applyPeerVolumes(vols);
    const key = heard.sort().join(', ');
    const box = hearing.getBox();
    const boxStr = box ? box.x0 + ',' + box.y0 + '-' + box.x1 + ',' + box.y1 : 'none';
    if (key !== this.lastCameraHeard) {
      this.lastCameraHeard = key;
      console.log('[Camera] Hearing: ' + (key || 'nobody') + ' | box ' + boxStr +
        ' | icons ' + (hearing.describe(now) || 'none'));
      // Debug on: a snapshot of the minimap at each change, to check who was
      // heard against what was on it.
      this.debugBundle?.markEvent('camera');
    }
    if (now - this.lastCameraStatusMs >= 5000) {
      this.lastCameraStatusMs = now;
      console.log('[Camera] Box ' + boxStr + ' | icons ' + (hearing.describe(now) || 'none') +
        ' | audible ids ' + ([...audible].join(',') || 'none'));
    }
  }

  /** Tells camera mode which players are dead (no icon, so never the unknown
   *  icon in the box). Unreadable data leaves it as it was. */
  private applyCameraDeaths(players: LivePlayerState[] | undefined): void {
    if (!this.cameraHearing || !this.session || !players || players.length === 0) return;
    const dead: string[] = [];
    for (const p of players) {
      if (!p.isDead) continue;
      const identity = readIdentity(p);
      const entry = identity ? this.rosterIdentities.find((r) => identityEquals(r.identity, identity)) : undefined;
      const index = entry ? this.session.allPlayers.indexOf(entry.player) : -1;
      if (index >= 0) dead.push('p' + index);
    }
    this.cameraHearing.setDead(dead);
    const key = dead.join(',');
    if (key !== this.lastCameraDead) {
      this.lastCameraDead = key;
      console.log('[Camera] Dead: ' + (key || 'none'));
    }
  }

  /** The camera-mode id of a peer: their place in the roster, found by Riot
   *  ID the way handlePeerPosition finds them (champion names are in each
   *  client's own language, so they cannot be compared). null if not found. */
  private cameraIdFor(name: string): string | null {
    if (this.cameraIds.has(name)) return this.cameraIds.get(name)!;
    const identity = readIdentity({ summonerName: name });
    const entry = identity ? this.rosterIdentities.find((r) => identityEquals(r.identity, identity)) : undefined;
    const index = entry && this.session ? this.session.allPlayers.indexOf(entry.player) : -1;
    const id = index >= 0 ? 'p' + index : null;
    if (!id) console.warn('[Camera] ' + name + ' is not on the roster, never heard in camera mode');
    this.cameraIds.set(name, id);
    return id;
  }

  /**
   * What to play when our own position is unknown or not trusted: teammates at
   * full volume, nobody else.
   *
   * Team audio is scored by membership and needs no coordinates, so it is
   * unaffected. Cross-team audio is scored by distance, and with no position of
   * our own there is no distance to score — so it is omitted, which
   * resolveProximityTargets turns into a fade-out for any peer currently
   * connected. The alternative is leaving the last gains in place, which means
   * continuing to hear people on the strength of where we used to be.
   */
  /**
   * Tell the server to forget our position, once per lost-tracking episode.
   *
   * Going quiet is not enough on its own: the server keeps serving the last
   * position it has for STALE_POSITION_MS, so silence alone leaves several
   * seconds during which peers are still scored against wherever we were last
   * seen. A recall makes this obvious — an instant teleport the tracker cannot
   * follow, so an enemy standing where we recalled from goes on hearing us
   * long after we are in base.
   *
   * The disown carries where the tracker last actually saw us, while that is
   * recent (LOST_ALLY_ANCHOR_MS): the server scores our teammates against it,
   * as we score them (applyLostVolumes). It is sent again when that changes —
   * a RESET or a respawn drops it, or it ages out — so the server never holds
   * one our own tracker has given up on.
   *
   * Otherwise idempotent: `coordsDisowned` is cleared only when real
   * coordinates start flowing again, so this sends one message, or two,
   * however long the episode lasts.
   */
  private disownCoords(): void {
    const seen = this.tracking?.getLastSeenPosition(LOST_ALLY_ANCHOR_MS) ?? null;
    if (this.coordsDisowned && seen === this.disownedWith) return;
    const position = this.tracking?.getLastPosition() ?? null;
    if (!this.coordsDisowned && (!position || (position.x === 0 && position.y === 0))) return;
    const at = seen ?? position ?? this.disownedWith;
    if (!at) return;
    this.coordsDisowned = true;
    this.disownedWith = seen;
    this.signaling.sendCoords(at.x, at.y, /*stale*/ true, null,
      seen ? this.tracking!.getLastSeenAgeMs() : undefined);
  }

  /**
   * What to play while the tracker cannot place us: teammates by distance
   * from where we were last seen, for LOST_ALLY_ANCHOR_MS, then (or with ally
   * proximity off, or nowhere to start from) all of them at full volume.
   * Nobody from the other team either way.
   *
   * Going straight to full volume made every teammate audible the moment the
   * tracker lost us, which in a lane crowded with icons is often: a 2026-10-09
   * test heard other lanes "all the time". A teammate the tracker lost is
   * scored the same way by the server from their side.
   *
   * The position we were last seen at is not sent as ours — it was disowned,
   * and cross-team peers stop hearing us. It goes only on this request, which
   * asks the server for allies alone; anyone else in the answer (a server
   * predating alliesOnly) is dropped here.
   */
  private async applyLostVolumes(): Promise<void> {
    const session = this.session;
    const seen = getAllyProximity() ? this.tracking?.getLastSeenPosition(LOST_ALLY_ANCHOR_MS) ?? null : null;
    if (!seen || !session || !this.volumeClient) {
      if (this.lostAnchor) console.log('[LoLProxChat] Still lost: teammates back at full volume');
      this.lostAnchor = null;
      this.applyTeamOnlyVolumes();
      return;
    }
    if (seen !== this.lostAnchor) {
      console.log('[LoLProxChat] Lost: scoring teammates from where we were last seen (' +
        Math.round(seen.x) + ', ' + Math.round(seen.y) + ')');
      this.lostAnchor = seen;
    }
    let result: { peerVolumes: Record<string, number> };
    try {
      result = await this.volumeClient.computeVolumes(
        seen, session.roomId, this.localSummonerName, /*allyProximity*/ true, /*alliesOnly*/ true);
    } catch (e) {
      console.error('[LoLProxChat] Volume computation failed:', e);
      this.applyTeamOnlyVolumes();
      return;
    }
    // The game ended while we waited.
    if (!this.audio || this.session !== session) return;
    const allies: Record<string, number> = {};
    for (const [name, state] of this.peerStates) {
      if (state.team !== session.localPlayer.team) continue;
      const v = result.peerVolumes[name];
      if (typeof v === 'number' && Number.isFinite(v)) allies[name] = v;
    }
    this.audio.applyPeerVolumes(allies);
  }

  private applyTeamOnlyVolumes(): void {
    if (!this.audio || !this.session) return;
    const teamVolumes: Record<string, number> = {};
    for (const [name, state] of this.peerStates) {
      if (state.team === this.session.localPlayer.team) teamVolumes[name] = 1.0;
    }
    this.audio.applyPeerVolumes(teamVolumes);
  }

  /** The panel toggles that change what we hear, as they read right now. */
  private audioToggles(): string {
    return 'cameraMode=' + getCameraOnly() +
      ' allyProximity=' + getAllyProximity() +
      ' voiceOnCamera=' + getCameraListen() +
      ' sharedReset=' + getSharedReset();
  }

  // The panel writes these straight to storage, so the session-start Settings
  // line was the only record of them — and a 2026-10-08 test had a player hear
  // their ally at full volume across the map for a whole game, which the
  // volumes said could only be ally proximity switched off, while the log said
  // it was on at the start. Logging the change itself settles that next time.
  private lastAudioToggles: string | null = null;
  private logAudioToggleChange(): void {
    // Runs on every tick, including the unsupported-map one that reads no
    // setting at all — a diagnostic must never be what breaks it.
    let now: string;
    try {
      now = this.audioToggles();
    } catch {
      return;
    }
    if (this.lastAudioToggles !== null && now !== this.lastAudioToggles) {
      console.log('[LoLProxChat] Settings changed: ' + now + ' (was ' + this.lastAudioToggles + ')');
    }
    this.lastAudioToggles = now;
  }

  // Log camera-listen transitions only — at 10 Hz a per-tick line would be the
  // next resizeOverlay-style log flood.
  private lastCameraListenState: string | null = null;
  private logCameraListen(listenPosition: { x: number; y: number } | null): void {
    if (!getCameraListen()) {
      this.lastCameraListenState = null;
      return;
    }
    const miss = listenPosition ? null : this.tracking?.getCameraMiss() ?? null;
    // The pixel count is worth logging but must stay OUT of the comparison key:
    // it moves by a pixel or two between frames, so including it made a steady
    // failure re-log continuously and read like rapid flapping in a report.
    const state = listenPosition ? 'camera' : 'fallback-champion:' + (miss ? miss.reason : 'unknown');
    if (state === this.lastCameraListenState) return;
    this.lastCameraListenState = state;
    console.log('[LoLProxChat] Voice on camera: hearing from ' + state +
      (listenPosition
        ? ' (' + Math.round(listenPosition.x) + ', ' + Math.round(listenPosition.y) + ')'
        : ' — camera rectangle not readable on the minimap (' +
          (miss ? miss.markedPixels : 0) + ' marked px)'));
  }

  private async handlePeerPosition(peer: PositionBroadcast): Promise<void> {
    if (!this.session || !this.audio) return;

    // Skip streamer mode players. The roster lookup goes through the same
    // identity rules as the local match, so the two can't drift apart and
    // leave this one silently matching nobody.
    const peerIdentity = readIdentity({ summonerName: peer.summonerName });
    const entry = peerIdentity
      ? this.rosterIdentities.find((r) => identityEquals(r.identity, peerIdentity))
      : undefined;
    if (entry && isStreamerMode(entry.player, this.session.hasTagLines)) return;

    const existing = this.peerStates.get(peer.summonerName);
    if (!existing) {
      const sameTeam = peer.team === this.session.localPlayer.team;
      console.log('[LoLProxChat] Peer joined: ' + peer.summonerName +
        ' (' + (sameTeam ? 'ALLY' : 'ENEMY') + ', ' + peer.championName + ')');
    }
    const peerState: PeerState = {
      summonerName: peer.summonerName,
      championName: peer.championName,
      team: peer.team as 'ORDER' | 'CHAOS',
      isMuted: peer.isMuted,
      isDead: peer.isDead,
    };

    this.peerStates.set(peer.summonerName, peerState);

    // Connect to peer (audio only — positions go via the server in v0.2)
    try {
      if (!this.audio.hasPeer(peer.summonerName)) {
        const isInitiator = this.localSummonerName < peer.summonerName;
        await this.audio.connectToPeer(peer.summonerName, isInitiator);
      }
    } catch (e) {
      console.error('[LoLProxChat] Failed to connect to peer:', peer.summonerName, e);
      this.peerStates.delete(peer.summonerName);
    }
  }

  private async handleSignal(signal: SignalMessage): Promise<void> {
    await this.audio?.handleSignal(signal);
  }

  private handlePeerLeave(name: string): void {
    this.audio?.disconnectPeer(name);
    this.peerStates.delete(name);
    this.broadcastOverlayState();
  }

  private computeLifecycleStatus(): string {
    const gs = this.lastGameState;
    if (!gs || !gs.isLeagueRunning) return 'Waiting for League of Legends';
    if (this.session) {
      // Not being heard at all outranks anything about proximity.
      if (this.audio?.getMicError?.()) return STATUS_MIC_BLOCKED;
      // Proximity being off is the whole story for this session, and unlike a
      // geometry warning it never resolves itself.
      if (this.session.proximityDisabledReason) return this.session.proximityDisabledReason;
      // A refused minimap region outranks everything below: tracking can never
      // leave SCANNING while it stands, and the log line that explains it is
      // only written to disk when Debug is already on. Optional call because
      // orchestrator test doubles implement only the surface they exercise.
      const refusal = this.tracking?.getGeometryRefusal?.() ?? null;
      if (refusal) return refusal;
      const ts = this.tracking?.getState();
      // A geometry problem is the most useful thing to say while nothing is
      // locked — including when tracking never started at all, which is what a
      // failed game-window query leaves behind. Once LOCKED it is moot, so a
      // warning that was never explicitly cleared cannot pin itself to the panel.
      if (this.geometryWarning && ts !== 'locked') return this.geometryWarning;
      if (ts === 'scanning') return 'Searching for your champion on the minimap';
      // LOCKED with no peers in the room — empty waiting state handled elsewhere
      return '';
    }
    // A refusal beats the phase text: without it the panel sits on
    // "Joining game..." forever with no hint that we decided not to join.
    if (this.lastSessionFailure) return this.sessionFailureText(this.lastSessionFailure.reason);

    const phase = gs.gameFlowPhase || 'None';
    switch (phase) {
      case 'None':         return 'In client';
      case 'Lobby':        return 'In lobby';
      case 'Matchmaking':  return 'Searching for match';
      case 'ReadyCheck':   return 'Ready check';
      case 'ChampSelect':  return 'In champion select';
      case 'GameStart':
      case 'InProgress':   return 'Joining game...';
      case 'WaitingForStats': return 'Game complete';
      case 'PreEndOfGame':
      case 'EndOfGame':    return 'End of game';
      default:             return phase;
    }
  }

  private broadcastOverlayState(): void {
    const audio = this.audio;
    const nearbyPeers = audio ? Array.from(this.peerStates.values())
      .map((p) => ({
        summonerName: p.summonerName,
        championName: p.championName,
        team: p.team,
        isMuted: p.isMuted,
        isMutedByLocal: audio.isPlayerMuted(p.summonerName),
        isDead: p.isDead,
      })) : [];

    const data = {
      selfMuted: this.selfMutedPref,
      muteAll: this.muteAllPref,
      nearbyPeers,
      trackingState: this.tracking?.getState() ?? 'none',
      lastPosition: this.tracking?.getLastPosition() ?? null,
      filteredImageUrl: this.tracking?.getFilteredImageUrl() ?? null,
      detectedMinimapBounds: this.tracking?.getDetectedMinimapScreenBounds() ?? null,
      localTeam: this.session?.localPlayer.team ?? null,
      lifecycleStatus: this.computeLifecycleStatus(),
      remoteReset: this.remoteReset && performance.now() < this.remoteReset.untilMs
        ? { from: this.remoteReset.from }
        : null,
    };

    // Auto-position the SCANNER window over the minimap whenever bounds
    // change (HUD scale, resolution swap, etc). The panel window is never
    // auto-moved — the user owns its position via drag.
    if (data.detectedMinimapBounds) {
      const mb = data.detectedMinimapBounds;
      const next = { x: mb.screenX, y: mb.screenY, w: mb.screenWidth, h: mb.screenHeight };
      const last = this.lastOverlayBounds;
      const changed = !last
        || Math.abs(next.x - last.x) > 4
        || Math.abs(next.y - last.y) > 4
        || Math.abs(next.w - last.w) > 4
        || Math.abs(next.h - last.h) > 4;
      const now = performance.now();
      if (changed && now - this.lastOverlayRepositionTime > 1000) {
        this.lastOverlayRepositionTime = now;
        this.lastOverlayBounds = next;
        invoke('position_scanner', {
          x: mb.screenX,
          y: mb.screenY,
          width: mb.screenWidth,
          height: mb.screenHeight,
        }).catch((e) => console.warn('[LoLProxChat] position_scanner failed:', e));
      }
    }

    // Push the scanner-specific scene (tracking dot + debug image + debug-on)
    // to the scanner window via Tauri events. We rely on the panel window
    // having access to a tauri-emit; reuse the existing invoke pattern so
    // background.ts doesn't need to know about scanner internals.
    emit('scanner:scene', {
      filteredImageUrl: data.filteredImageUrl,
      lastPosition: data.lastPosition,
      debugEnabled: window.__lolproxchat_debug_enabled === true,
    }).catch(() => { /* scanner may not be ready yet — non-fatal */ });

    // Broadcast panel-relevant state to the overlay UI
    window.dispatchEvent(new CustomEvent('overlayUpdate', { detail: data }));
  }

  // Public controls (called from overlay via messaging)
  toggleSelfMute(): boolean {
    this.selfMutedPref = !this.selfMutedPref;
    this.audio?.setSelfMuted(this.selfMutedPref);
    this.broadcastOverlayState();
    return this.selfMutedPref;
  }
  toggleMuteAll(): boolean {
    this.muteAllPref = !this.muteAllPref;
    this.audio?.setMuteAll(this.muteAllPref);
    this.broadcastOverlayState();
    return this.muteAllPref;
  }
  /**
   * "Wrong position?" in the panel: drop the tracker's lock and find the
   * champion again. The next position tick sees SCANNING and disowns the old
   * coordinates, so nobody goes on hearing us from the wrong spot meanwhile.
   */
  resetPosition(): void {
    if (!this.tracking) return;
    if (!this.tracking.resetPosition()) {
      console.log('[LoLProxChat] Position reset ignored — dead; we stay at the body until respawn');
    }
    // Shared RESET on: ask everyone else in the game who has it on to re-find
    // their icon too. A no-op with it off (see SignalingService).
    if (getSharedReset() && this.signaling.requestResetAll()) {
      console.log('[LoLProxChat] Shared RESET: asked the others in the game to rescan too');
    }
  }

  /**
   * Another player pressed RESET with shared RESET on. Rescan — without
   * avoiding anything, since nobody has said our lock is wrong — but only if
   * our own toggle is on now, at most once per SHARED_RESET_RECEIVE_MS, and
   * only from a clean lock (TrackingService.rescan). `from` is shown in the
   * panel only when it names a player in this room who is also on this
   * game's roster; it is never used for anything else.
   */
  private handleRemoteReset(from: string): void {
    if (!getSharedReset()) {
      console.warn('[LoLProxChat] Shared RESET received with the setting off — ignored');
      return;
    }
    if (!this.tracking) return;
    const now = performance.now();
    if (now - this.lastRemoteResetMs < SHARED_RESET_RECEIVE_MS) {
      console.log('[LoLProxChat] Shared RESET ignored — one was acted on under ' +
        SHARED_RESET_RECEIVE_MS / 1000 + 's ago');
      return;
    }
    const fromIdentity = this.peerStates.has(from) ? readIdentity({ summonerName: from }) : null;
    const known = fromIdentity && this.rosterIdentities.some((r) => identityEquals(r.identity, fromIdentity)) ? from : null;
    if (!this.tracking.rescan()) {
      // Dead, holding, merged with a teammate or already scanning: either
      // there is nothing to re-find, or the tracker is re-finding us already.
      console.log('[LoLProxChat] Shared RESET ignored — not on a clean lock (' + this.tracking.getState() + ')');
      return;
    }
    this.lastRemoteResetMs = now;
    console.log('[LoLProxChat] Shared RESET from ' + (known ?? 'another player') + ' — rescanning');
    this.remoteReset = { from: known, untilMs: now + SHARED_RESET_NOTICE_MS };
    this.broadcastOverlayState();
  }
  toggleMutePlayer(name: string): boolean { return this.audio?.toggleMutePlayer(name) ?? false; }
  setPlayerVolume(name: string, volume: number): void { this.audio?.setPlayerVolume(name, volume); }
  setScanRate(fps: number): void {
    if (!this.tracking) return;
    const clamped = Math.max(1, Math.min(60, Math.round(fps)));
    // Restarting the scan loop resets warmup + classifier timers, so a slider
    // drag used to tear tracking down dozens of times a second (NotOtakuu's log
    // has ~50 setScanRate in one second). The overlay debounces the drag; this
    // is the backstop for any caller that doesn't.
    if (clamped === this.tracking.getScanFps()) return;
    console.log('[LoLProxChat] Scan rate changed to ' + clamped + ' FPS');
    this.tracking.stop();
    this.tracking.start(() => {
      // Position updates handled by volume tick
    }, clamped);
  }
  setPTTState(held: boolean): void { this.audio?.setPTTState(held); }
  /** Remembered so each new session's AudioService starts with them: the
   *  panel sends a setting once, and a new game used to get the defaults. */
  private audioSettings: Record<string, unknown> = {};
  updateSettings(settings: any): void {
    this.audioSettings = { ...this.audioSettings, ...settings };
    this.audio?.updateSettings(settings);
  }
  applyInputDevice(id: string | null): Promise<void> | void { return this.audio?.applyInputDevice(id); }
  applyOutputDevice(id: string | null): Promise<void> | void { return this.audio?.applyOutputDevice(id); }
  /** Settings → "App audio (OBS)": voices played by lolproxchat.exe itself. */
  applyAppAudio(enabled: boolean): Promise<void> | void { return this.audio?.setAppAudio(enabled); }
  applyAppAudioDevice(name: string | null): Promise<void> | void { return this.audio?.setAppAudioDevice(name); }

  getSessionPlayers(): { summonerName: string; championName: string; team: string }[] {
    if (!this.session) return [];
    return this.session.allPlayers.map((p) => ({
      summonerName: p.summonerName,
      championName: p.championName,
      team: p.team,
    }));
  }

  /**
   * Receive minimap screen bounds from calibration overlay and convert to
   * capture-relative coordinates for the tracking service.
   */
  setMinimapCalibration(bounds: { screenX: number; screenY: number; screenWidth: number; screenHeight: number }): void {
    if (!this.tracking) {
      console.warn('[LoLProxChat] setMinimapCalibration called but no tracking service');
      return;
    }
    const capture = this.tracking.captureBounds;
    // Convert screen coordinates to capture-relative coordinates
    const region = {
      x: bounds.screenX - capture.x,
      y: bounds.screenY - capture.y,
      width: bounds.screenWidth,
      height: bounds.screenHeight,
    };
    console.log('[LoLProxChat] Calibration bounds (screen):', JSON.stringify(bounds));
    console.log('[LoLProxChat] Calibration region (capture-relative):', JSON.stringify(region));
    this.tracking.setMinimapRegion(region);
  }

  /**
   * Read MinimapScale from League's game.cfg. The file is an INI-style config
   * with [Section] headers. MinimapScale is under [HUD] and ranges from 0.0 to
   * 3.0 — the calibration in `TrackingService.setMinimapScaleFromConfig` is
   * fitted at scale 0 and scale 3.
   * The Rust side computes the install dir and reads only `Config/game.cfg`;
   * the frontend never handles arbitrary paths.
   */
  private readMinimapScale(callback: (scale: number | null) => void): void {
    invoke<string>('read_league_config_file')
      .then(text => this.parseMinimapScale(text, callback))
      .catch(err => {
        console.warn('[LoLProxChat] Failed to read game.cfg:', err);
        callback(null);
      });
  }

  private parseMinimapScale(text: string, callback: (scale: number | null) => void): void {
    const lines = text.split('\n');
    let inHudSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inHudSection = trimmed.toLowerCase() === '[hud]';
        continue;
      }
      if (inHudSection && trimmed.toLowerCase().startsWith('minimapscale=')) {
        const rawVal = trimmed.split('=')[1].trim();
        const val = parseFloat(rawVal);
        if (!isNaN(val)) {
          console.log('[LoLProxChat] MinimapScale raw="' + rawVal + '" parsed=' + val);
          // Applied anyway: a Riot range change should show up in the log as a
          // wrong-looking minimap region we can explain, not be clamped into a
          // wrong region silently.
          if (val < 0 || val > 3) {
            console.warn('[LoLProxChat] MinimapScale ' + val +
              ' is outside the expected 0.0-3.0 range — minimap region may be wrong');
          }
          callback(val);
          return;
        }
      }
    }
    console.warn('[LoLProxChat] MinimapScale not found in game.cfg, text length=' + text.length);
    callback(null);
  }

  /**
   * 5s housekeeping: refresh the game-window warning the panel shows while
   * scanning, then pick up MinimapScale changes from game.cfg.
   *
   * Re-anchoring capture bounds when the window actually moves is deliberately
   * NOT wired up — it tears the in-flight capture frame against the canvas and
   * invalidates any stored calibration, and a mid-game monitor move is rare
   * enough to cost less than that risk. A moved window is logged and left alone.
   */
  private async pollGameGeometry(): Promise<void> {
    // The two awaits below can outrun the 5s timer; two overlapping polls would
    // each be free to re-apply the minimap scale, which resets tracking to
    // SCANNING and drops the lock.
    if (this.geometryPollRunning) return;
    this.geometryPollRunning = true;
    try {
      const current = this.tracking?.getGameRect() ?? null;
      if (current) {
        let info: GameWindowInfoDto | null = null;
        try {
          info = await invoke<GameWindowInfoDto>('get_game_window_info');
        } catch (e) {
          console.warn('[LoLProxChat] get_game_window_info failed:', e);
        }
        const decision = decideGameRectUpdate(current, info);
        this.geometryWarning = decision.warning;
        if (decision.action === 'apply' && decision.rect) {
          const moved = rectStr(decision.rect);
          if (moved !== this.loggedMovedRect) {
            this.loggedMovedRect = moved;
            console.warn('[LoLProxChat] League window moved to ' + moved +
              ' — capture stays on ' + rectStr(current) + ' until the next game');
          }
        }
      }

      const scale = await new Promise<number | null>((resolve) => this.readMinimapScale(resolve));
      if (scale !== null && this.tracking && scale !== this.lastMinimapScale) {
        console.log('[LoLProxChat] MinimapScale changed:', this.lastMinimapScale, '->', scale);
        this.lastMinimapScale = scale;
        this.tracking.setMinimapScaleFromConfig(scale);
      }
    } finally {
      this.geometryPollRunning = false;
    }
  }

  /**
   * Follow the local player's death and respawn.
   *
   * While dead we stay where we died, for proximity in both directions, for
   * the whole death timer: the tracker freezes our position there (onDeath)
   * rather than treating the vanished icon as a lost lock. Before v0.5.10 no
   * death was ever detected (see localDeathState), so a death played out as a
   * lost lock instead — audible for 2-5s, then cut, then a rescan — which is
   * what testers heard as inconsistent.
   *
   * Death is only visible on the 3s game-state poll, but League says how long
   * the timer is, so the respawn is scheduled from that rather than waiting up
   * to 3s for the poll to notice.
   */
  private applyDeathState(death: { isDead: boolean; respawnTimer: number } | null): void {
    if (!this.session || !death) return;
    const local = this.session.localPlayer;
    const trackerDead = this.tracking?.getState() === TrackingState.DEAD;
    if (death.isDead && (!local.isDead || (this.tracking && !trackerDead))) {
      // (The second half: a session created mid-death seeds local.isDead from
      // the roster, so the transition would otherwise never reach the tracker.)
      // A poll can read the roster just before League clears isDead; with under
      // a second left on a timer we already acted on, that is not a new death.
      if (this.respawnedAtMs > 0 && performance.now() - this.respawnedAtMs < 3500 && death.respawnTimer < 1) return;
      local.isDead = true;
      local.respawnTimer = death.respawnTimer;
      this.tracking?.onDeath();
      console.log('[LoLProxChat] Died — respawn in ' + death.respawnTimer.toFixed(1) +
        's; holding position where we died until then');
      this.scheduleRespawn(death.respawnTimer);
    } else if (death.isDead && local.isDead) {
      // League counts the timer down, so each poll re-aims the respawn. A
      // reading of 0 while still dead is League a moment behind itself, not a
      // cancellation — keep the respawn already scheduled.
      local.respawnTimer = death.respawnTimer;
      if (death.respawnTimer > 0) this.scheduleRespawn(death.respawnTimer);
    } else if (!death.isDead && local.isDead) {
      this.respawn('game state');
    }
  }

  /**
   * Death state once a second while in a game, on top of the 3s game-state
   * poll. The tracker disowns our position 2s after it loses the icon, so a
   * death seen only on the 3s poll often cut a dying player out of enemy audio
   * and then put them back at their body a moment later.
   */
  private async pollDeath(): Promise<void> {
    if (this.deathPollRunning || !this.session) return;
    this.deathPollRunning = true;
    try {
      const players = await this.gameState.pollLivePlayers();
      if (this.session) this.applyDeathState(localDeathState(players, this.session.localPlayer));
      this.applyCameraDeaths(players);
    } finally {
      this.deathPollRunning = false;
    }
  }

  private scheduleRespawn(seconds: number): void {
    if (this.respawnTimerId !== null) clearTimeout(this.respawnTimerId);
    this.respawnTimerId = null;
    if (!(seconds > 0)) return;
    this.respawnTimerId = setTimeout(() => {
      this.respawnTimerId = null;
      this.respawn('respawn timer');
    }, seconds * 1000);
  }

  private respawn(source: string): void {
    if (this.respawnTimerId !== null) clearTimeout(this.respawnTimerId);
    this.respawnTimerId = null;
    if (!this.session || !this.session.localPlayer.isDead) return;
    this.session.localPlayer.isDead = false;
    this.session.localPlayer.respawnTimer = 0;
    this.respawnedAtMs = performance.now();
    this.tracking?.onRespawn();
    console.log('[LoLProxChat] Respawned (' + source + ') — rescanning from the fountain');
  }

  private endSession(): void {
    this.positionTickRunning = false;
    this.sessionActive = false;
    if (this.respawnTimerId !== null) clearTimeout(this.respawnTimerId);
    this.respawnTimerId = null;
    if (this.deathPollId !== null) clearInterval(this.deathPollId);
    this.deathPollId = null;

    if (this.volumeTickId !== null) {
      clearInterval(this.volumeTickId);
      this.volumeTickId = null;
    }
    if (this.configPollId !== null) {
      clearInterval(this.configPollId);
      this.configPollId = null;
    }

    this.skinIconsAbort?.abort();
    this.skinIconsAbort = null;
    this.cameraHearing = null;
    this.cameraIds.clear();
    this.lastCameraHeard = '';
    this.lastCameraDead = '';
    this.lastCameraStatusMs = 0;
    this.tracking?.setCameraHearing?.(null);
    this.tracking?.setDebugSink?.(null);
    this.tracking?.stop();
    this.tracking = null;
    this.volumeClient = null;
    // The next game starts with nothing disowned.
    this.coordsDisowned = false;
    this.disownedWith = null;
    this.lostAnchor = null;
    if (this.debugBundle || isLoggingEnabled()) {
      this.debugBundle = null;
      this.bundleChain = this.bundleChain.then(async () => {
        await flushLogBuffer();
        await DebugBundle.finish();
      });
    }
    this.audio?.cleanup();
    this.signaling.leaveRoom();
    this.gameState.clearSession();
    this.session = null;
    this.peerStates.clear();
    this.remoteReset = null;
    this.lastRemoteResetMs = -Infinity;
    this.lastAudioToggles = null;
    this.localSummonerName = '';
    this.rosterIdentities = [];
    this.clearSessionAttemptState();
    // Allow re-positioning on the next session
    this.lastOverlayBounds = null;
    this.lastOverlayRepositionTime = 0;
    this.geometryWarning = null;
    this.loggedMovedRect = null;

    // Hide the scanner window so it doesn't float wherever the minimap last was
    invoke('hide_scanner').catch(() => { /* non-fatal */ });
    // And the speaking overlay, emptied first so it does not show the last
    // speakers when the next game brings it back.
    this.speaking.reset();
    this.cameraIconUrls.clear();
    this.lastSpeakersKey = '';
    emit('speakers:update', { entries: [] }).catch(() => { /* non-fatal */ });
    invoke('hide_speakers').catch(() => { /* non-fatal */ });

    // Notify overlay that session ended
    window.dispatchEvent(new CustomEvent('sessionEnded'));
  }
}
