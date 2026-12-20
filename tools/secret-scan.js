#!/usr/bin/env node
'use strict';

// 提交前的密钥检查 —— 给 .github/workflows/notion-sync.yml 的「提交推送」步骤用，也可以手动跑。
//
//   node tools/secret-scan.js          只查本次改动 / 新增的文件（CI 用这个）
//   node tools/secret-scan.js --all    查整份仓库
//
// 这个仓库是公开的。2026-12-20 发现 tools/reencrypt-private-data.js 的注释里写着管理员密码的真实值，
// 在公开仓库里放了两个多月 —— 这个脚本就是为了别再出这种事：提交前扫一遍，命中就让步骤失败，
// 后面的「提交推送」不会执行。
//
// 查三类东西：
//   1. 已知的令牌格式（GitHub / Notion / OpenAI 风格 / AWS / Slack / 私钥）
//   2. 已作废密码的 sha256 —— 只存哈希不存明文，防着旧值被原样再提交
//   3. 当前正在用的密码和令牌 —— 由 CI 用环境变量 ADMIN_KEY / NOTION_TOKEN 传进来，脚本只做「原文有没有出现」
//      的判断，不会把它们打印出来
//
// 退出码：0 = 干净；1 = 有命中（输出里只有文件、行号、类型和打码后的片段）。

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SKIP_FILES = new Set(['functions/_data/private-data.json']); // 本来就是密文
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|ico|bmp|apk|idsig|zip|gz|woff2?|ttf|mp4|pdf)$/i;

const PATTERNS = [
    [/gh[pousr]_[A-Za-z0-9]{36,44}/g, 'GitHub 令牌'],
    [/github_pat_[A-Za-z0-9_]{50,}/g, 'GitHub 细粒度令牌'],
    [/ntn_[A-Za-z0-9]{40,}/g, 'Notion 令牌'],
    [/secret_[A-Za-z0-9]{40,}/g, 'Notion 旧版令牌'],
    [/sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, 'OpenAI 风格密钥'],
    [/AKIA[0-9A-Z]{16}/g, 'AWS Access Key'],
    [/xox[baprs]-[A-Za-z0-9-]{10,}/g, 'Slack 令牌'],
    [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '私钥'],
];

// 已作废的管理员密码（2026-12-20 之前的那几个）。sha256，不存明文。
const RETIRED_SHA256 = [
    'c4c361776a1b1de555e9c2cc368ba22e7ebd45ef06fd726341d75e12d8c2f3b8',
    'f9f53a3bb74270858001afedd427ffc04b38f4f460598d866ea0b12e1fd102ec',
];

const LIVE = [process.env.ADMIN_KEY, process.env.NOTION_TOKEN]
    .map(v => (v == null ? '' : String(v)))
    .filter(v => v.length >= 8);

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
const RETIRED = new Set(RETIRED_SHA256.filter(h => /^[0-9a-f]{64}$/.test(h)));

function mask(s) {
    if (s.length <= 6) return '******';
    return s.slice(0, 3) + '…（长度 ' + s.length + '）';
}

function lineOf(text, idx) { let n = 1; for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++; return n; }

function scanText(text) {
    const hits = [];
    for (const [re, name] of PATTERNS) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text))) hits.push({ idx: m.index, kind: name, sample: mask(m[0]) });
    }
    // 按「词」切出来查已作废的密码：字母数字 @ _ - + . 连成的串
    const words = text.match(/[A-Za-z0-9@_+.\-]{6,80}/g) || [];
    for (const w of words) {
        for (const c of [w, w.replace(/[.]+$/, '')]) {
            if (c.length >= 8 && RETIRED.has(sha(c))) hits.push({ idx: text.indexOf(c), kind: '已作废的密码', sample: mask(c) });
        }
    }
    for (const v of LIVE) {
        let at = text.indexOf(v);
        if (at >= 0) hits.push({ idx: at, kind: '当前在用的密码/令牌', sample: mask(v) });
    }
    return hits;
}

function git(args) {
    const r = cp.spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + (r.stderr || '').trim());
    return r.stdout || '';
}

function changedFiles() {
    const out = git(['status', '--porcelain', '--untracked-files=all']);
    const files = [];
    for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let p = line.slice(3);
        const arrow = p.indexOf(' -> ');
        if (arrow >= 0) p = p.slice(arrow + 4);
        p = p.replace(/^"|"$/g, '');
        files.push(p);
    }
    return files;
}

function allFiles() {
    return git(['ls-files']).split('\n').map(s => s.trim()).filter(Boolean);
}

function main() {
    const all = process.argv.includes('--all');
    let files;
    try {
        files = (all ? allFiles() : changedFiles())
            .filter(f => f && !SKIP_FILES.has(f) && !BINARY_EXT.test(f))
            .filter(f => !f.split('/').some(d => SKIP_DIRS.has(d)));
    } catch (e) {
        console.error('密钥检查：拿不到文件列表 —— ' + e.message);
        process.exit(2);
    }
    files = Array.from(new Set(files)).sort();

    let scanned = 0, skipped = 0;
    const found = [];
    for (const f of files) {
        const p = path.join(ROOT, f);
        let buf;
        try {
            if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue; // 删掉的文件
            buf = fs.readFileSync(p);
        } catch (e) { skipped++; continue; }
        if (buf.length > 60 * 1024 * 1024) { skipped++; continue; }
        if (buf.subarray(0, 8000).indexOf(0) >= 0) { skipped++; continue; } // 二进制
        scanned++;
        const text = buf.toString('utf8');
        for (const h of scanText(text)) found.push({ file: f, line: lineOf(text, h.idx), kind: h.kind, sample: h.sample });
    }

    if (found.length) {
        console.error('密钥检查：发现 ' + found.length + ' 处疑似密钥，提交已阻止。');
        for (const h of found.slice(0, 40)) console.error('  ' + h.file + ':' + h.line + '  [' + h.kind + ']  ' + h.sample);
        if (found.length > 40) console.error('  …还有 ' + (found.length - 40) + ' 处');
        console.error('处理：把这些值从文件里删掉（或换成占位符）再重新运行；');
        console.error('      如果是 Notion 表格里填了令牌/密码，改掉对应条目；');
        console.error('      已经推上去过的，按泄露处理 —— 先作废，再清理。');
        process.exit(1);
    }
    console.log('密钥检查通过：' + (all ? '全仓库' : '本次改动') + '扫描了 ' + scanned + ' 个文本文件' +
        (skipped ? '（跳过 ' + skipped + ' 个二进制/超大文件）' : '') +
        (LIVE.length ? '，并确认当前在用的 ' + LIVE.length + ' 个密码/令牌没有出现在仓库里' : '') + '。');
}

main();
