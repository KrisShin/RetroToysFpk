#!/usr/bin/env node
// 把 EmulatorJS 4.3.0-pre 的 emulator.min.js 汉化成 RetroToys 离线包使用的版本。
//
// 用法：
//   node tools/patch-ejs-zh.mjs <上游 emulator.min.js> <输出 emulator.min.js>
//
// 所有替换都断言出现次数；上游版本变化导致次数不符时直接失败，避免静默改错。
// 这里只处理“不经过 localization/zh.json”的硬编码字符串，以及我们的两个
// 打包定制：强制 plain 核心、核心选项名清洗。

import fs from "node:fs";
import path from "node:path";

const [, , input, output] = process.argv;
if (!input || !output) {
    console.error("用法: node tools/patch-ejs-zh.mjs <input emulator.min.js> <output emulator.min.js>");
    process.exit(2);
}

let source = fs.readFileSync(input, "utf8");

if (!source.includes('"4.3.0-pre"')) {
    console.error(`错误: ${input} 不是 EmulatorJS 4.3.0-pre 的构建产物`);
    process.exit(1);
}

const patches = [
    // 设置菜单分区标题 / 硬编码选项
    ['="Disk "+(n+1)', '="磁盘 "+(n+1)', 1],
    ['"Graphics Settings"', '"图形设置"', 1],
    ['{0:"0 deg",1:"90 deg",2:"180 deg",3:"270 deg"}', '{0:"0 度",1:"90 度",2:"180 度",3:"270 度"}', 1],
    ['"Screen Capture"', '"录屏与截图"', 1],
    ['{0:"native",1:"1x",2:"2x",3:"3x"}', '{0:"原始",1:"1x",2:"2x",3:"3x"}', 1],
    [
        '{1048576:"1 Mbit/sec",2097152:"2 Mbit/sec",2621440:"2.5 Mbit/sec",3145728:"3 Mbit/sec",4194304:"4 Mbit/sec"}',
        '{1048576:"1 Mbit/秒",2097152:"2 Mbit/秒",2621440:"2.5 Mbit/秒",3145728:"3 Mbit/秒",4194304:"4 Mbit/秒"}',
        1,
    ],
    [
        '{65536:"64 Kbit/sec",131072:"128 Kbit/sec",196608:"192 Kbit/sec",262144:"256 Kbit/sec",327680:"320 Kbit/sec"}',
        '{65536:"64 Kbit/秒",131072:"128 Kbit/秒",196608:"192 Kbit/秒",262144:"256 Kbit/秒",327680:"320 Kbit/秒"}',
        1,
    ],
    ['"Speed Options"', '"速度"', 1],
    ['"Input Options"', '"输入"', 1],
    ['"Save States"', '"即时存档"', 1],
    [
        '{0:"Disabled",30:"30 seconds",60:"1 minute",300:"5 minutes",600:"10 minutes",900:"15 minutes",1800:"30 minutes"}',
        '{0:"关闭",30:"30 秒",60:"1 分钟",300:"5 分钟",600:"10 分钟",900:"15 分钟",1800:"30 分钟"}',
        1,
    ],
    // 虚拟手柄：原始复选框文字、分区标题、localization 参数共 3 处。
    // 应用固定中文，替换后 localization 回退为中文本身，不影响显示。
    ['"Virtual Gamepad"', '"虚拟手柄"', 3],
    ['"Backend Core Options"', '"核心选项"', 1],
    ['"RetroArch Options ("', '"RetroArch 选项 ("', 1],
    ['"Controller Port Devices"', '"手柄端口设备"', 1],
    ['createPopup("Control Settings"', 'createPopup("控制设置"', 1],

    // 打包定制 1：只发布 plain WebGL2 核心，禁止请求 -legacy / -thread 变体。
    // 原始逻辑在 WebGL2 探测失败或 SharedArrayBuffer 可用时会拼出本地不存在的文件。
    [
        'let s=this.supportsWebgl2&&this.webgl2Enabled?"":"-legacy",o=this.getCore()+(n?"-thread":"")+s+"-wasm.data";',
        'let o=this.getCore()+"-wasm.data";',
        1,
    ],

    // 打包定制 2：核心选项名去掉厂商前缀并转成可读标题。
    // 上游只取最后一个 "-" 之后，遇到 "mgba_..." / "snes9x_..." 会显示成选项值本身。
    [
        'a=s.split("|")[0].replace(/_/g," ").replace(/.+\\-(.+)/,"$1")',
        'a=s.split("|")[0].replace(/^[a-z0-9]+_/i,"").replace(/_/g," ").replace(/\\b\\w/g,c=>c.toUpperCase())',
        1,
    ],

    // 打包定制 3：修复 4.3.0-pre 的 text 下载分支。
    // 上游把 "files.length > 0" 判断写了两遍，导致文本响应永远返回 CacheItem，
    // 金手指码库 JSON 和 cores/reports 解析都会失败。先处理 text 再走原分支。
    [
        'if(p.files&&p.files.length>0)if(p.files.length>0)r({data:p,headers:{"content-length":p.files.reduce((e,t)=>e+(t.bytes.byteLength||0),0)}});else{let e=p.files[0].bytes;if("text"===c||s.type&&"text"===s.type.toLowerCase()){e=(new TextDecoder).decode(e);try{e=JSON.parse(e)}catch(e){}}r({data:e,headers:{"content-length":e.byteLength||e.length}})}else',
        'if(p.files&&p.files.length>0)if("text"===c||s&&s.type&&"text"===s.type.toLowerCase()){let e=p.files[0].bytes;e=(new TextDecoder).decode(e);try{e=JSON.parse(e)}catch(e){}r({data:e,headers:{"content-length":e.byteLength||e.length}})}else r({data:p,headers:{"content-length":p.files.reduce((e,t)=>e+(t.bytes.byteLength||0),0)}});else',
        1,
    ],

    // text 分支修好后，压缩 worker 不能再按文本下载：7z/zip 需要原始字节，
    // 只有 rar 需要把 libunrar.js 当字符串拼接。
    [
        'const s=await this.EJS.downloadFile(n,this.EJS.downloadType.support.name,null,!1,{responseType:"text",method:"GET"},!1,this.EJS.downloadType.support.dontCache);',
        'const s=await this.EJS.downloadFile(n,this.EJS.downloadType.support.name,null,!1,{responseType:"rar"===e?"text":"arraybuffer",method:"GET"},!1,this.EJS.downloadType.support.dontCache);',
        1,
    ],
    [
        'new Blob([e.data],{type:"application/wasm"})',
        'new Blob([e.data.files&&e.data.files[0]?e.data.files[0].bytes:e.data],{type:"application/wasm"})',
        1,
    ],

    // 音量：4.3 的 OpenAL 输出链路是 source -> currentCtx.gain -> destination。
    // 有主 gain 时只改主 gain；同时改 source 会变成 volume²（声音过小）。
    [
        '!(this.isNetplay&&this.netplay&&this.netplay.setVolume(e))&&this.Module.AL&&this.Module.AL.currentCtx&&this.Module.AL.currentCtx.sources&&this.Module.AL.currentCtx.sources.forEach(t=>{t.gain.gain.value=e})',
        '!(this.isNetplay&&this.netplay&&this.netplay.setVolume(e))&&((c)=>{if(!c)return;if(c.gain&&c.gain.gain)return void(c.gain.gain.value=e);if(c.sources){const s=Array.isArray(c.sources)?c.sources:Object.values(c.sources);s.forEach(t=>{try{t&&t.gain&&t.gain.gain&&(t.gain.gain.value=e)}catch(t){}})}})(this.Module&&this.Module.AL&&this.Module.AL.currentCtx)',
        1,
    ],

    // 金手指码库：RetroToys 传入的是 File，File 没有 startsWith，
    // 上游 getBaseFileName 会在码库加载时抛错并隐藏「从数据库导入」。
    [
        'if(e&&"game"!==this.config.gameUrl&&!this.config.gameUrl.startsWith("blob:"))return this.config.gameUrl.split("/").pop().split("#")[0].split("?")[0];',
        'if(e&&this.config.gameUrl instanceof File)return this.config.gameUrl.name;if(e&&"game"!==this.config.gameUrl&&"string"==typeof this.config.gameUrl&&!this.config.gameUrl.startsWith("blob:"))return this.config.gameUrl.split("/").pop().split("#")[0].split("?")[0];',
        1,
    ],

    // 金手指码库加载顺序：RetroToys 目录里只有 <system>.json，上游却先请求
    // cheats.json。飞牛网关会把不存在的静态文件回退成 200 的前端 HTML，
    // 上游直接 JSON.parse 抛错后整块隐藏「从数据库导入」。改为先取系统库，
    // 且任何非 JSON 响应都视为该 URL 不可用，再回退另一个 URL。
    [
        'const i=this.config.cheatPath+"cheats.json",n=this.config.cheatPath+e+".json",s=async e=>{const t=await this.downloadFile(e,"cheats",null,!0,{responseType:"text",method:"GET"});return-1===t?null:t.data};try{let t=await s(i);if(null===t&&(this.debug&&console.log(`[Cheats] cheats.json not found. Trying ${e}.json fallback...`),t=await s(n),null===t))throw new Error(`Cheat JSON not found at ${i} or ${n}`);"string"==typeof t&&(t=JSON.parse(t)),t&&t.data&&"object"==typeof t.data&&!Array.isArray(t.data)&&(t=t.data),o=t&&t.systems&&t.systems[e]?t.systems[e]:t&&t[e]?t[e]:t,c.style.display="";',
        'const i=this.config.cheatPath+"cheats.json",n=this.config.cheatPath+e+".json",s=async e=>{const t=await this.downloadFile(e,"cheats",null,!0,{responseType:"text",method:"GET"});return-1===t?null:t.data},__rtLoadDb=async t=>{let i=await s(t);if(null===i)return null;if("string"==typeof i)try{i=JSON.parse(i)}catch(e){return null}i&&i.data&&"object"==typeof i.data&&!Array.isArray(i.data)&&(i=i.data);let n=null;return i&&i.systems&&i.systems[e]?n=i.systems[e]:i&&i[e]?n=i[e]:i&&"object"==typeof i&&(n=i),!n||"object"!=typeof n||Array.isArray(n)?null:n};try{o=(await __rtLoadDb(n))||{},Object.keys(o).length||(this.debug&&console.log(`[Cheats] ${e}.json not usable. Trying cheats.json fallback...`),o=(await __rtLoadDb(i))||{});if(!Object.keys(o).length)throw new Error(`Cheat JSON not found at ${n} or ${i}`);c.style.display="";',
        1,
    ],

    // 码库固定 URL；EJS 下载缓存默认存 5 天，强制 dontCache 才能热更新条目。
    [
        'downloadFile(e,"cheats",null,!0,{responseType:"text",method:"GET"})',
        'downloadFile(e,"cheats",null,!0,{responseType:"text",method:"GET"},!1,!0)',
        1,
    ],

    // updateCheatUI 先 resetCheat()，未勾选条目不再回传代码给核心。
    // 某些核心解析多行 GameShark 代码会卡死主线程，即使只是传 enabled=false。
    [
        'this.elements.cheatRows.appendChild(o),this.cheatChanged(t,i,s)};',
        'this.elements.cheatRows.appendChild(o),t&&this.cheatChanged(t,i,s)};',
        1,
    ],

    // 游戏下拉显示中文别名；option.value 仍是英文原名，不能改。
    [
        't.value=e,t.innerText=e,d.select.appendChild(t)',
        't.value=e,t.innerText="function"==typeof window.RT_cheatGameLabel?window.RT_cheatGameLabel(e):e,d.select.appendChild(t)',
        1,
    ],

    // 码库加载结果写入本地诊断（仅系统键/条数/错误消息，不含 URL），
    // 便于用户导出日志直接定位「从数据库导入」为什么不显示。
    [
        'u&&(d.select.value=u),b(d.select.value)}catch(e){this.debug&&console.error("Cheat file load error:",e.message),c.style.display="none",o={},b(null)}',
        'u&&(d.select.value=u),b(d.select.value);try{window.RT_DIAG&&window.RT_DIAG.log("cheat_db",{result:"ok",stage:"load",system:e,count:a.length})}catch(e){} }catch(t){this.debug&&console.error("Cheat file load error:",t.message);try{window.RT_DIAG&&window.RT_DIAG.log("cheat_db",{result:"error",stage:"load",system:e,detail:t.message})}catch(e){}c.style.display="none",o={},b(null)}',
        1,
    ],

    // 功能定制：连发间隔默认 200ms；新增「长按连发」「默认连发」。
    // 100ms 在低端设备/触屏上容易丢键，所以默认改为 200ms。
    [
        'getSettingValue(e){return this.allSettings[e]||this.settings[e]||null}',
        'getSettingValue(e){return this.allSettings[e]||(this.settings&&this.settings[e])||null}',
        1,
    ],
    [
        'this.defaultAutoFireInterval=100,this.autofireIntervals={}',
        'this.defaultAutoFireInterval=200,this.autofireIntervals={},this.autofireLongPressTimers={}',
        1,
    ],
    [
        'isAutofireEnabled(e,t){const i=this.controls[e]&&this.controls[e][t];return i&&!0===i.autofire}',
        'isAutofireEnabled(e,t){const i=this.controls[e]&&this.controls[e][t];return i&&"boolean"==typeof i.autofire?i.autofire:"enabled"===this.getSettingValue("autofireDefault")}autofireLongPressEnabled(){return"enabled"===this.getSettingValue("autofireLongPress")}beginAutofire(e,t,i,n){const s=`${e}-${t}`;this.autofireLongPressTimers[s]&&(clearTimeout(this.autofireLongPressTimers[s]),delete this.autofireLongPressTimers[s]);if(!this.autofireLongPressEnabled())return void this.startAutofire(e,t,i);n||this.gameManager.simulateInput(e,t,i);this.autofireLongPressTimers[s]=setTimeout(()=>{delete this.autofireLongPressTimers[s],this.started&&this.startAutofire(e,t,i)},400)}endAutofire(e,t,i){const n=`${e}-${t}`;if(this.autofireLongPressTimers[n])return clearTimeout(this.autofireLongPressTimers[n]),delete this.autofireLongPressTimers[n],void this.gameManager.simulateInput(e,t,0);const s=!!this.autofireIntervals[n];this.stopAutofire(e,t);(!s||i)&&this.gameManager.simulateInput(e,t,0)}',
        1,
    ],
    [
        'this.gameManager&&this.gameManager.simulateInput(t,i,0)}this.autofireIntervals={}}',
        'this.gameManager&&this.gameManager.simulateInput(t,i,0)}this.autofireIntervals={};for(const e in this.autofireLongPressTimers)clearTimeout(this.autofireLongPressTimers[e]);this.autofireLongPressTimers={}}',
        1,
    ],
    [
        'if(this.autofireIntervals[n])return;let s=!0;const o=this.getAutofireInterval(e,t);this.autofireIntervals[n]=setInterval(()=>{',
        'if(this.autofireIntervals[n])return;let s=!0;const o=this.getAutofireInterval(e,t);this.gameManager&&this.gameManager.simulateInput(e,t,i);this.autofireIntervals[n]=setInterval(()=>{',
        1,
    ],
    [
        'this.isAutofireEnabled(t,i)&&!n?o?this.stopAutofire(t,i):this.startAutofire(t,i,s):this.gameManager.simulateInput(t,i,a)',
        'this.isAutofireEnabled(t,i)&&!n?o?this.endAutofire(t,i,!1):this.beginAutofire(t,i,s,!1):this.gameManager.simulateInput(t,i,a)',
        1,
    ],
    [
        'this.isAutofireEnabled(i,t)&&!a?s?this.stopAutofire(i,t):this.startAutofire(i,t,n):this.gameManager.simulateInput(i,t,o)',
        'this.isAutofireEnabled(i,t)&&!a?s?this.endAutofire(i,t,!1):this.beginAutofire(i,t,n,!1):this.gameManager.simulateInput(i,t,o)',
        1,
    ],
    [
        '"touchend"===e.type||"touchcancel"===e.type?(e.target.classList.remove("ejs_virtualGamepad_button_down"),window.setTimeout(()=>{this.stopAutofire(0,s),this.gameManager.simulateInput(0,s,0)})):(e.target.classList.add("ejs_virtualGamepad_button_down"),this.gameManager.simulateInput(0,s,o),this.isAutofireEnabled(0,s)&&!t&&this.startAutofire(0,s,o))',
        '"touchend"===e.type||"touchcancel"===e.type?(e.target.classList.remove("ejs_virtualGamepad_button_down"),window.setTimeout(()=>{this.isAutofireEnabled(0,s)&&!t?this.endAutofire(0,s,!0):this.gameManager.simulateInput(0,s,0)})):(e.target.classList.add("ejs_virtualGamepad_button_down"),this.gameManager.simulateInput(0,s,o),this.isAutofireEnabled(0,s)&&!t&&this.beginAutofire(0,s,o,!0))',
        1,
    ],
    [
        'i.checked=this.controls[t][o]&&!0===this.controls[t][o].autofire',
        'i.checked=this.isAutofireEnabled(t,o)',
        2,
    ],
    [
        'this.controls[t][i].autofire=e.target.checked,e.target.checked||this.stopAutofire(t,i),this.saveSettings()',
        'this.controls[t][i].autofire=e.target.checked,e.target.checked||this.endAutofire(t,i,!1),this.saveSettings()',
        1,
    ],
    [
        'c(this.localization("Autofire Interval"),"autofireInterval",{20:"20ms",50:"50ms",100:"100ms",200:"200ms",500:"500ms"},"100",v,!0),s(v);',
        'c(this.localization("Autofire Interval"),"autofireInterval",{20:"20ms",50:"50ms",100:"100ms",200:"200ms",500:"500ms"},"200",v,!0),c(this.localization("Long Press Autofire"),"autofireLongPress",{disabled:this.localization("Disabled"),enabled:this.localization("Enabled")},"disabled",v,!0),c(this.localization("Default Autofire"),"autofireDefault",{disabled:this.localization("Disabled"),enabled:this.localization("Enabled")},"disabled",v,!0),s(v);',
        1,
    ],
    // 菜单栏呼出方式新增「关闭」：不挂鼠标监听，避免误触弹出。
    [
        'c(this.localization("Menubar Mouse Trigger"),"menubarBehavior",{downward:this.localization("Downward Movement"),anywhere:this.localization("Movement Anywhere")},"downward",v,!0)',
        'c(this.localization("Menubar Mouse Trigger"),"menubarBehavior",{downward:this.localization("Downward Movement"),anywhere:this.localization("Movement Anywhere"),disabled:this.localization("Off")},"downward",v,!0)',
        1,
    ],
    [
        'this.menu.mousemoveListener&&this.removeEventListener(this.menu.mousemoveListener),"downward"===(this.preGetSetting("menubarBehavior")||"downward")?this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",i):this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",e),this.addEventListener(this.elements.parent,"click",e)',
        'this.menu.mousemoveListener&&(this.removeEventListener(this.menu.mousemoveListener),this.menu.mousemoveListener=null),this.menu.clickListener&&(this.removeEventListener(this.menu.clickListener),this.menu.clickListener=null);if("disabled"===(this.preGetSetting("menubarBehavior")||"downward"))return;"downward"===(this.preGetSetting("menubarBehavior")||"downward")?this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",i):this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",e),this.menu.clickListener=this.addEventListener(this.elements.parent,"click",e)',
        1,
    ],
    [
        'this.preGetSetting("menubarBehavior")||"downward"',
        'this.getSettingValue("menubarBehavior")||"downward"',
        2,
    ],
    [
        'this.menu.clickListener&&(this.removeEventListener(this.menu.clickListener),this.menu.clickListener=null);if("disabled"===(this.getSettingValue("menubarBehavior")||"downward"))return;"downward"===(this.getSettingValue("menubarBehavior")||"downward")?this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",i):this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",e),this.menu.clickListener=this.addEventListener(this.elements.parent,"click",e)',
        'this.menu.clickListener&&(this.removeEventListener(this.menu.clickListener),this.menu.clickListener=null);const behavior=this.getSettingValue("menubarBehavior")||"downward";if(!this.menu.fallbackButton){const btn=this.createElement("button");btn.type="button",btn.className="ejs_menu_fallback",btn.innerText="菜单",btn.style.cssText="position:absolute;top:calc(8px + env(safe-area-inset-top,0px));right:calc(8px + env(safe-area-inset-right,0px));z-index:6;padding:4px 9px;border:0;border-radius:999px;background:rgba(0,0,0,.45);color:#fff;font:12px/1.4 sans-serif;cursor:pointer;opacity:.6;",this.addEventListener(btn,"click",e=>{e.preventDefault(),e.stopPropagation(),this.menu.toggle()}),this.addEventListener(btn,"mouseenter",()=>{btn.style.opacity="1"}),this.addEventListener(btn,"mouseleave",()=>{btn.style.opacity=".6"}),this.elements.parent.appendChild(btn),this.menu.fallbackButton=btn}this.menu.fallbackButton.style.display="disabled"===behavior?"":"none";if("disabled"===behavior)return;"downward"===behavior?this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",i):this.menu.mousemoveListener=this.addEventListener(this.elements.parent,"mousemove",e),this.menu.clickListener=this.addEventListener(this.elements.parent,"click",e)',
        1,
    ],
];

for (const [from, to, expected] of patches) {
    const count = source.split(from).length - 1;
    if (count !== expected) {
        console.error(`错误: 期望 ${JSON.stringify(from)} 出现 ${expected} 次，实际 ${count} 次`);
        process.exit(1);
    }
    source = source.split(from).join(to);
}

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, source);
console.log(`patched -> ${output} (${patches.length} 组替换)`);
