"use strict";
/* 音频解锁与主音量同步（与 play.js 按加载顺序共享全局作用域） */
// ---------------------------------------------------------------- 音频解锁

/**
 * 手机浏览器 / WebView 的自动播放策略：没有用户手势时 AudioContext 会处于
 * suspended，而 EmulatorJS 的主循环依赖音频时钟，表现就是「卡在第一帧、没声音」。
 * 因此播放页不再自动启动（EJS_startOnLoaded = false），由用户点击「开始游戏」
 * 产生手势后再启动；下面再做一个兜底，处理「已点击但音频仍被挂起」的 WebView。
 */
/**
 * 音量/静音最终 master。
 *
 * 4.3 核心的音频不一定走 Module.AL.currentCtx（实际日志里 contexts 可能一直
 * 为 0，但声音仍然存在），所以不能只依赖 OpenAL 对象。这里在 AudioNode
 * 连接 destination 的时候统一插入一个 master GainNode：
 *
 *   任意音频节点 -> master GainNode -> AudioDestinationNode
 *
 * 这样无论核心用什么 AudioContext / 什么时候创建上下文，音量控制都落在
 * 同一个最终节点上。netplay 的 MediaStreamDestination 不经过 destination，
 * 不受影响。
 */
const rtAudioMasters = [];

function rtAudioWanted() {
  const emu = window.EJS_emulator;
  if (!emu) return 0.5;
  return emu.muted ? 0 : emu.volume;
}

function installAudioDestinationHook() {
  if (typeof AudioNode === "undefined" || AudioNode.prototype.__rtHooked) return;
  AudioNode.prototype.__rtHooked = true;
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest) {
    try {
      if (dest && dest.context && dest === dest.context.destination) {
        const ac = dest.context;
        let master = ac.__rtMasterGain;
        if (!master) {
          master = ac.createGain();
          master.gain.value = rtAudioWanted();
          ac.__rtMasterGain = master;
          rtAudioMasters.push(master);
          origConnect.call(master, dest);
        }
        return origConnect.apply(this, [master].concat([].slice.call(arguments, 1)));
      }
    } catch (e) {}
    return origConnect.apply(this, arguments);
  };
}

/**
 * 上下文创建晚于 setVolume 时补同步；每 500ms 校准一次所有 master。
 * 同时把 OpenAL 自己的 context.gain 固定为 1，避免 volume²。
 */
function installAudioVolumeSync() {
  if (installAudioVolumeSync.timer) return;
  installAudioVolumeSync.timer = setInterval(() => {
    const emu = window.EJS_emulator;
    if (!emu || emu.isNetplay) return;
    const want = emu.muted ? 0 : emu.volume;
    if (!Number.isFinite(want)) return;

    for (const master of rtAudioMasters) {
      try {
        if (master && master.gain && Math.abs(master.gain.value - want) > 0.001) {
          master.gain.value = want;
        }
      } catch (e) {}
    }

    const al = emu.Module && emu.Module.AL;
    const ctx = al && al.currentCtx;
    if (ctx && ctx.gain && ctx.gain.gain) {
      try {
        if (Math.abs(ctx.gain.gain.value - 1) > 0.001) ctx.gain.gain.value = 1;
      } catch (e) {}
    }
  }, 500);
}

/** 音量/静音诊断：记录 setVolume 调用后的 AL 上下文状态，便于真机排查。 */
function installAudioVolumeProbe() {
  const emu = window.EJS_emulator;
  if (!emu || emu.__rtVolumeProbe || typeof emu.setVolume !== "function") return;
  emu.__rtVolumeProbe = true;
  const orig = emu.setVolume.bind(emu);
  emu.setVolume = function (volume) {
    const rv = orig(volume);
    try {
      const al = emu.Module && emu.Module.AL;
      const ctx = al && al.currentCtx;
      window.RT_DIAG.log("audio_volume", {
        volume: volume,
        muted: emu.muted,
        contexts: al && al.contexts ? Object.keys(al.contexts).length : 0,
        gain: ctx && ctx.gain && ctx.gain.gain ? ctx.gain.gain.value : null,
        masters: rtAudioMasters.length,
        master: rtAudioMasters.length && rtAudioMasters[rtAudioMasters.length - 1].gain
          ? rtAudioMasters[rtAudioMasters.length - 1].gain.value
          : null,
        audioState: ctx && ctx.audioCtx ? ctx.audioCtx.state : null,
      });
    } catch (e) {}
    return rv;
  };
}

function getAudioCtx() {
  try {
    return window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx || null;
  } catch {
    return null;
  }
}

/** 尝试恢复音频上下文，返回是否发起了 resume。 */
function resumeAudio() {
  const ctx = getAudioCtx();
  if (!ctx || ctx.state === "running") return false;
  try {
    const p = ctx.resume();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {}
  return true;
}

/** 在游戏画面上挂手势监听，直到音频真正 running 后自行摘除。 */
function armAudioUnlock() {
  const host = $("#game");
  if (!host || host.dataset.audioUnlock === "1") return;
  host.dataset.audioUnlock = "1";
  const cleanup = () => {
    host.removeEventListener("pointerdown", unlock);
    host.removeEventListener("touchstart", unlock);
    delete host.dataset.audioUnlock;
  };
  const unlock = () => {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const wasSuspended = ctx.state !== "running";
    if (wasSuspended) resumeAudio();
    setTimeout(() => {
      if (getAudioCtx()?.state !== "running") return;
      cleanup();
      if (wasSuspended) toast("声音已开启");
    }, 150);
  };
  host.addEventListener("pointerdown", unlock);
  host.addEventListener("touchstart", unlock, { passive: true });
}

/** 启动后检查音频状态；仍被挂起时提示用户点一下画面。 */
function ensureAudio() {
  const ctx = getAudioCtx();
  if (!ctx || ctx.state === "running") return;
  resumeAudio();
  armAudioUnlock();
  setTimeout(() => {
    if (getAudioCtx()?.state !== "running") toast("点击画面以启用声音");
  }, 300);
}
