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
