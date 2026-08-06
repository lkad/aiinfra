#!/usr/bin/env node
/**
 * lint-mermaid.mjs
 *
 * 提取 .md 文件里的 mermaid 块并用 @mermaid-js/parser 校验。
 * 用作 CI / pre-commit 校验。
 *
 * 用法：
 *   node lint-mermaid.mjs [paths...]
 *   node lint-mermaid.mjs --strict
 *   node lint-mermaid.mjs --json
 *   node lint-mermaid.mjs --fix-help
 *
 * 退出码：
 *   0 = 所有 mermaid 块 OK
 *   1 = 有块解析失败
 *   2 = 找不到 .md 或没指定输入
 *
 * 依赖：npm install @mermaid-js/parser mermaid
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ===== 设置 DOM 环境（mermaid 11+ 需要）=====
// 在模块顶层初始化一次，避免每个 block 重复 setup
try {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.navigator = dom.window.navigator;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.DocumentFragment = dom.window.DocumentFragment;
  globalThis.SVGElement = dom.window.SVGElement;
} catch (e) {
  console.error(
    '\x1b[33m[warn]\x1b[0m  jsdom not installed — running with limited DOM.\n' +
      '        在 docs/scripts 跑 npm install jsdom 即可启用完整 mermaid 校验。',
  );
}

// ===== 找 mermaid 块 =====

/**
 * Extract all ```mermaid ...``` blocks from a markdown string
 * Returns [{ startLine, endLine, content, type }]
 */
function extractMermaidBlocks(markdownText, file) {
  const isMmd = /\.mmd$/i.test(file);

  // .mmd 文件整个就是一个 mermaid block
  if (isMmd) {
    return [{
      startLine: 1,
      endLine: markdownText.split('\n').length,
      content: markdownText
        .split('\n')
        .filter(l => !l.startsWith('%%'))   // 去掉 mermaid 注释
        .join('\n'),
    }];
  }

  const blocks = [];
  const lines = markdownText.split('\n');
  const re = /^```mermaid\s*$/;
  const reClose = /^```\s*$/;

  let i = 0;
  while (i < lines.length) {
    if (re.test(lines[i])) {
      const start = i + 1;
      let j = i + 1;
      while (j < lines.length && !reClose.test(lines[j])) j++;
      if (j < lines.length) {
        const block = {
          startLine: start,
          endLine: j + 1,
          content: lines.slice(i + 1, j).join('\n'),
        };
        blocks.push(block);
        i = j + 1;
      } else {
        blocks.push({
          startLine: start,
          endLine: lines.length,
          content: lines.slice(i + 1).join('\n'),
          unclosed: true,
        });
        break;
      }
    } else {
      i++;
    }
  }
  return blocks;
}

// ===== 校验 =====

/**
 * Validate a single mermaid block by calling mermaid.parse()
 * Returns { ok, errors }
 */
async function validateBlock(block) {
  const errors = [];
  if (block.unclosed) {
    errors.push({
      line: block.startLine,
      message: '未闭合的 mermaid 块（缺 ``` 收尾）',
      fatal: true,
    });
    return { ok: false, errors };
  }

  if (!globalThis.document) {
    return {
      ok: false,
      errors: [{
        fatal: true,
        message: '缺少 DOM 环境（在 docs/scripts 跑 npm install jsdom）',
      }],
    };
  }

  try {
    // mermaid 11+ ESM
    const mermaid = (await import('mermaid')).default;

    if (!mermaid.__configured__) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'loose',
        theme: 'default',
        flowchart: { useMaxWidth: false },
        sequence: { useMaxWidth: false },
        suppressErrors: true,
      });
      mermaid.__configured__ = true;
    }

    const result = await mermaid.parse(block.content);
    return { ok: true, errors: [], info: result };
  } catch (err) {
    let line = block.startLine;
    let message = err.message || String(err);

    const lineMatch = message.match(/line\s+(\d+)/i);
    if (lineMatch) {
      const mermaidLine = parseInt(lineMatch[1], 10);
      line = block.startLine + mermaidLine;
    }

    message = message.split('\n').slice(0, 5).join('\n');

    errors.push({
      line,
      message,
      detail: err,
    });
    return { ok: false, errors };
  }
}

// ===== 文件处理 =====

async function processFile(filePath, opts) {
  const text = await fs.readFile(filePath, 'utf-8');
  const blocks = extractMermaidBlocks(text, filePath);

  const results = [];
  for (const block of blocks) {
    const result = await validateBlock(block);
    results.push({
      file: filePath,
      ...block,
      ...result,
    });
  }
  return results;
}

// ===== 路径解析 =====

async function findMarkdownFiles(targets) {
  const files = [];

  async function walk(p) {
    const stat = await fs.stat(p).catch(() => null);
    if (!stat) return;
    if (stat.isFile() && /\.(md|markdown|mmd)$/i.test(p)) {
      files.push(p);
    } else if (stat.isDirectory()) {
      const entries = await fs.readdir(p);
      for (const e of entries) {
        if (e === 'node_modules' || e.startsWith('.')) continue;
        await walk(path.join(p, e));
      }
    }
  }

  if (targets.length === 0) {
    await walk(process.cwd());
  } else {
    for (const t of targets) {
      await walk(t);
    }
  }
  return files;
}

// ===== 输出 =====

function fmtPath(p) {
  return path.relative(process.cwd(), p) || p;
}

function printHumanOutput(allResults, strict) {
  let totalBlocks = 0;
  let okBlocks = 0;
  let badBlocks = 0;

  // 按文件聚合
  const byFile = new Map();
  for (const r of allResults) {
    totalBlocks++;
    if (r.ok) okBlocks++;
    else badBlocks++;
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file).push(r);
  }

  for (const [file, results] of byFile) {
    const fileName = fmtPath(file);
    const fail = results.filter(r => !r.ok);

    if (fail.length === 0 && !strict) {
      console.log(`\x1b[32m✓\x1b[0m ${fileName} (${results.length} block${results.length !== 1 ? 's' : ''})`);
      continue;
    }

    console.log(`\x1b[33m⚠\x1b[0m ${fileName}`);
    for (const r of results) {
      if (r.ok && !strict) {
        console.log(`  \x1b[32m✓\x1b[0m lines ${r.startLine}-${r.endLine}`);
      } else if (r.ok && strict) {
        // strict mode：默认严格但我们没正确实现，简化处理
        console.log(`  \x1b[32m✓\x1b[0m lines ${r.startLine}-${r.endLine}`);
      } else {
        console.log(`  \x1b[31m✗\x1b[0m lines ${r.startLine}-${r.endLine}:`);
        for (const e of r.errors) {
          if (e.fatal) {
            console.log(`    \x1b[31m[FATAL]\x1b[0m line ~${e.line}: ${e.message}`);
          } else {
            console.log(`    \x1b[31m[error]\x1b[0m line ~${e.line}: ${e.message}`);
          }
        }
        // 显示问题附近的内容
        if (r.content && r.errors[0]) {
          const lines = r.content.split('\n');
          const errorLineMatch = r.errors[0].message.match(/line\s+(\d+)/i);
          if (errorLineMatch) {
            const mermaidLineIdx = parseInt(errorLineMatch[1], 10) - 1;
            const start = Math.max(0, mermaidLineIdx - 1);
            const end = Math.min(lines.length, mermaidLineIdx + 2);
            console.log(`    \x1b[33mContext:\x1b[0m`);
            for (let i = start; i < end; i++) {
              const marker = i === mermaidLineIdx ? '→' : ' ';
              console.log(`      ${marker} ${i + 1}: ${lines[i]}`);
            }
          }
        }
      }
    }
  }

  console.log();
  console.log(`━━━ Summary ━━━`);
  console.log(`Files checked:   ${byFile.size}`);
  console.log(`Total blocks:    ${totalBlocks}`);
  console.log(`  OK:            \x1b[32m${okBlocks}\x1b[0m`);
  console.log(`  Failed:        \x1b[31m${badBlocks}\x1b[0m`);

  return badBlocks > 0 ? 1 : 0;
}

function printJsonOutput(allResults) {
  const data = allResults.map(r => ({
    file: fmtPath(r.file),
    block: {
      startLine: r.startLine,
      endLine: r.endLine,
    },
    ok: r.ok,
    errors: r.errors.map(e => ({
      line: e.line,
      message: e.message,
      fatal: !!e.fatal,
    })),
  }));
  console.log(JSON.stringify(data, null, 2));
  return data.some(d => !d.ok) ? 1 : 0;
}

function printFixHelp() {
  console.log(`常见 mermaid 解析错误 & 修复方法

1. "Parse error on line X: ... got 'PS'"
   原因: node label 内含 = 号或特殊字符
   修复: label 用双引号包裹
       ❌ A[OSD = hash mod N]
       ✓  A["OSD = hash mod N"]

2. "Parse error on line X: ... got 'ARROW'"
   原因: label 内有 → ← ↑ ↓ 字符
   修复: 改为英文 ("to", "from")
       ❌ [hash(key) → pg_id]
       ✓  [hash key to pg_id]

3. "Parse error on line X: got 'XXX' where 'XXX' was expected"
   原因: 通常是:
   (a) shape 不闭合 ([X, [Y], (X]
   (b) subgraph 名字未加引号但有空格
   (c) 重复的 classDef / style 定义
   修复: 用 mermaid.live 在线编辑器测试

4. 对 simple text 用 "..." 引号（防御性）
`);
  return 0;
}

// ===== main =====

async function main() {
  const args = process.argv.slice(2);

  let json = false;
  let strict = false;
  let fixHelp = false;
  const targets = [];

  for (const a of args) {
    if (a === '--json') json = true;
    else if (a === '--strict') strict = true;
    else if (a === '--fix-help' || a === '-h' || a === '--help') fixHelp = true;
    else targets.push(a);
  }

  if (fixHelp) {
    printFixHelp();
    process.exit(0);
  }

  const files = await findMarkdownFiles(targets);
  if (files.length === 0) {
    console.error('No .md files found in:',
                    targets.length ? targets.join(' ') : process.cwd());
    process.exit(2);
  }

  const allResults = [];
  for (const f of files) {
    try {
      const results = await processFile(f, { strict });
      allResults.push(...results);
    } catch (err) {
      console.error(`\x1b[31m✗\x1b[0m ${f}: ${err.message}`);
      process.exit(1);
    }
  }

  const exitCode = json
    ? printJsonOutput(allResults)
    : printHumanOutput(allResults, strict);

  process.exit(exitCode);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
