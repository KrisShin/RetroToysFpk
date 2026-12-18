"use strict";
/* 金手指前备份、码库选择器与 EmulatorJS 存档钩子（与 play.js 按加载顺序共享全局作用域） */
// ---------------------------------------------------------------- 金手指前备份

let cheatBackupBusy = false;

/**
 * 首次「未启用 → 启用」某个金手指时，同步抓一份当前状态并上传到 NAS 的
 * cheat 槽位。抓取发生在点击的捕获阶段，早于 EJS 切换勾选/写入内存，
 * 因此拿到的是启用金手指之前的状态。已有其他金手指启用时不覆盖。
 */
function installCheatGuard() {
  // 挂在 document 上而不是 cheatMenu：菜单可能在 start 事件之后才创建/替换，
  // 用捕获阶段监听可以确保无论菜单何时出现都能拦截勾选动作。
  if (document.__rtCheatGuard) return;
  document.__rtCheatGuard = true;
  document.addEventListener(
    "click",
    (ev) => {
      const emu = window.EJS_emulator;
      if (!emu) return;
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      if (target.closest(".ejs_cheat_row_button")) return; // 删除按钮
      const row = target.closest(".ejs_cheat_row");
      if (!row) return;
      const input = row.querySelector('input[type="checkbox"]');
      // EJS 只给 label 绑定切换逻辑，点复选框本身不会更新 emu.cheats；
      // 复选框的 checked 在 click 事件前就已经翻转过，不能用来判断意图。
      if (!input || target === input) return;
      if (input.checked) return; // label 点击时 checked 仍是旧值：true = 正在关闭
      if (Array.isArray(emu.cheats) && emu.cheats.some((c) => c.checked)) return;
      armCheatBackup();
    },
    true
  );
}

/**
 * 「从数据库导入」的游戏下拉增强：
 *  - 加一个搜索框，中文别名 / 英文原名都能过滤；
 *  - 记住本游戏手动选过的码库条目，下次打开自动选中（中文 ROM 名无法自动匹配）。
 * 通过 MutationObserver 挂载，不改 EmulatorJS 的菜单结构。
 */
// 当前游戏内的码库搜索词；关闭/重开「添加作弊」时保留，切换游戏（重新进
// 播放页）自然清空。
let cheatFilterQuery = "";

function enhanceCheatGamePicker() {
  const sub = document.querySelector(".ejs_cheat_parent");
  if (!sub) return;
  const select = sub.querySelector("select");
  if (!select || select.dataset.rtSearch === "1") return;
  select.dataset.rtSearch = "1";

  // 记录完整列表。移动端浏览器不支持 option.hidden 过滤，必须重建 <option>。
  // 注意 EJS 是异步填充码库的：增强执行时可能只有占位项，后面才 append 510 项，
  // 所以 fullOptions 需要在首次输入/列表增长时重新抓取。
  const capture = () =>
    [...select.options].map((o) => ({ value: o.value, text: o.textContent }));
  let fullOptions = capture();
  let filtered = false;
  const placeholder = fullOptions.find((o) => !o.value) || null;

  const key = "rt-cheat-game:" + gameId;
  try {
    const saved = localStorage.getItem(key);
    if (saved && allOptions.some((o) => o.value === saved)) {
      select.value = saved;
      select.dispatchEvent(new Event("change"));
    }
  } catch (e) {}

  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "搜索游戏（中文 / English）";
  input.setAttribute("autocomplete", "off");
  input.style.cssText =
    "width:100%;margin:4px 0 8px;padding:6px 8px;border-radius:4px;" +
    "border:1px solid #555;background:#222;color:#eee;font-size:13px;";
  select.parentNode.insertBefore(input, select);

  const apply = () => {
    const q = input.value.trim().toLowerCase();
    cheatFilterQuery = input.value;

    // 列表还没填完时先不要过滤；等 EJS append 完，下一次输入再抓全量。
    if (!filtered || select.options.length > fullOptions.length) {
      const now = capture();
      if (now.length >= fullOptions.length) fullOptions = now;
    }
    if (!q && select.options.length > 1) fullOptions = capture();

    const selected = select.value;
    const matched = fullOptions.filter(
      (o) => o.value && (!q || (o.text + " " + o.value).toLowerCase().includes(q))
    );

    select.innerHTML = "";
    if (placeholder) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = placeholder.text;
      select.appendChild(opt);
    }
    for (const item of matched) {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.text;
      select.appendChild(opt);
    }

    const keep = [...select.options].some((o) => o.value === selected);
    select.value = keep ? selected : "";
    if (!keep && selected) select.dispatchEvent(new Event("change"));
    filtered = !!q;
  };

  input.value = cheatFilterQuery;
  input.addEventListener("input", apply);
  apply();

  // 码库是异步 append 的；如果增强时列表还没到，等它填好后再套用当前搜索词。
  if (fullOptions.length <= 1) {
    const timer = setInterval(() => {
      if (select.options.length > 1) {
        fullOptions = capture();
        if (input.value.trim()) apply();
        clearInterval(timer);
      }
    }, 100);
    setTimeout(() => clearInterval(timer), 5000);
  }

  select.addEventListener("change", () => {
    try {
      localStorage.setItem(key, select.value);
    } catch (e) {}
  });
}

function watchCheatGamePicker() {
  // 不用全页 MutationObserver：EJS 启动/运行时 DOM 变动很频繁，逐次执行
  // document.querySelector 会拖死主线程（表现为白屏、页面卡死）。
  // 只在点击「添加作弊」后补一次增强，弹窗由该点击处理器同步创建。
  document.addEventListener(
    "click",
    (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      const btn = target.closest(".ejs_button");
      if (!btn || !/添加作弊|Add Cheat/i.test(btn.innerText || "")) return;
      setTimeout(enhanceCheatGamePicker, 0);
    },
    false
  );
}

async function armCheatBackup() {
  if (cheatBackupBusy) return;
  const gm = window.EJS_emulator && window.EJS_emulator.gameManager;
  if (!gm) return;
  let data = null;
  let kind = "state";
  try {
    data = gm.getState();
  } catch (e) {
    // 部分核心没有 EmulatorJSGetState（mGBA 就是），退回游戏内存档。
    data = null;
  }
  if (!data || !data.length) {
    try {
      data = gm.getSaveFile();
      kind = "sram";
    } catch (e) {
      data = null;
    }
  }
  if (!data || !data.length) return;
  cheatBackupBusy = true;
  try {
    if (kind === "state") {
      await uploadState("cheat", data, true);
      toast("已创建金手指前备份");
    } else {
      await uploadCheatSram(data);
      toast("已创建金手指前游戏内存档备份");
    }
  } catch (e) {
    toast("金手指备份失败：" + e.message);
  } finally {
    cheatBackupBusy = false;
  }
}

async function uploadCheatSram(data) {
  if (!data || !data.length) throw new Error("存档为空");
  const res = await fetch(api(`/api/games/${gameId}/save/cheat`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  await reloadSaves();
}

async function restoreCheatBackup() {
  const emu = window.EJS_emulator;
  const gm = emu && emu.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  const item = state.saves && state.saves.cheat;
  if (!item) return toast("还没有金手指前备份");
  const isSram = item.kind === "sram";
  const yes = await askConfirm(
    "恢复金手指前存档",
    isSram
      ? "将关闭所有金手指，并恢复到首次启用金手指前的游戏内存档；恢复后游戏会重新启动。是否继续？"
      : "将关闭所有金手指，并恢复到首次启用金手指之前的进度。是否继续？",
    "恢复"
  );
  if (!yes) return;
  try {
    if (Array.isArray(emu.cheats)) {
      emu.cheats.forEach((c) => { c.checked = false; });
      if (typeof emu.updateCheatUI === "function") emu.updateCheatUI();
      if (typeof emu.saveSettings === "function") emu.saveSettings();
    }
  } catch (e) {}
  if (!isSram) {
    await loadStateWithUndo("cheat", "已恢复金手指前存档");
    return;
  }
  try {
    const res = await fetch(api(`/api/games/${gameId}/save/cheat`));
    if (!res.ok) throw new Error(res.status === 404 ? "备份为空" : "读取失败");
    const data = new Uint8Array(await res.arrayBuffer());
    if (!data.length) throw new Error("备份为空");
    // 不在运行中的核心上直接写 SRAM / 重启（不同核心的 FS 刷新可能阻塞）。
    // 把备份覆盖到 auto 存档，下次进入游戏时由现有的 SRAM 预载流程写入核心。
    const put = await fetch(api(`/api/games/${gameId}/save/auto`), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: data,
    });
    if (!put.ok) throw new Error("HTTP " + put.status);
    state.sramData = data;
    state.lastSramHash = rtHashBytes(data);
    await reloadSaves();
    toast("已恢复金手指前存档，请退出并重新进入游戏");
  } catch (e) {
    toast("恢复失败：" + e.message);
  }
}

/** 手动读云端 SRAM（游戏内菜单的 load save）。 */
async function loadSramWithUndo() {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  let backup;
  try {
    backup = await captureCurrentState();
  } catch (err) {
    return toast("无法备份当前进度，已取消读档：" + err.message);
  }
  try {
    const data = await downloadSram();
    if (!data || !data.length) throw new Error("云端 SRAM 为空");
    let savePath = "";
    for (const p of rtSramCandidates(gm, window.EJS_emulator)) {
      if (rtWriteSramAt(gm, p, data)) { savePath = p; break; }
    }
    if (!savePath) throw new Error("写入核心虚拟文件系统校验失败");
    gm.loadSaveFiles();
    rtCacheSramPath(savePath);
    state.sramData = data;
    state.lastSramHash = rtHashBytes(data);
    reloadSaves().catch(() => {});
    undoToast("已读取云端 SRAM", backup);
  } catch (err) {
    toast("读档失败：" + err.message);
  }
}

/** 侧栏「恢复」：读取隐藏备份（误触读档前的状态）。 */
async function restoreEmergencyBackup() {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  const info = state.saves.backup;
  if (!info) return toast("没有可恢复的备份");
  const yes = await askConfirm(
    "恢复误触前的进度",
    `备份来自 ${fmtTime(info.updatedAt)}（执行读档前自动保存）。恢复会替换当前进度，是否继续？`,
    "恢复"
  );
  if (!yes) return;
  let data;
  try {
    data = await downloadBackup();
  } catch (err) {
    return toast("读取备份失败：" + err.message);
  }
  let current = null;
  try { current = gm.getState(); } catch {}
  try {
    gm.loadState(data);
    if (current && current.length) undoToast("已恢复备份进度", current);
    else toast("已恢复备份进度");
  } catch (err) {
    toast("恢复失败：" + err.message);
  }
}

// ---------------------------------------------------------------- EmulatorJS 挂钩

/** 由 loader.js 调用：保存即时存档 */
window.EJS_onSaveState = async function (e) {
  try {
    const slot = "quick";
    await uploadState(slot, e.state, true);
    toast("已保存即时存档");
  } catch (err) {
    toast("存档失败：" + err.message);
  }
};

/** 由 loader.js 调用：读取即时存档（无参数，需要自己取） */
window.EJS_onLoadState = async function () {
  await loadStateWithUndo("quick", "已读取即时存档");
};

/** 游戏内 SRAM 保存 */
window.EJS_onSaveSave = async function (e) {
  try {
    let data = e && e.save;
    if (!data) data = window.EJS_emulator.gameManager.getSaveFile();
    await uploadSram(data);
  } catch (err) {
    console.warn("sram upload failed", err);
  }
};

/** 游戏内 SRAM 读取 */
window.EJS_onLoadSave = async function () {
  await loadSramWithUndo();
};
