/**
 * Epic 2B 回归测试：区域截图存储、PyMuPDF 裁剪、/api/clip HTTP 鉴权与缓存、
 * 回收站彻底删除清理、以及公式提取与大小写不敏感 LaTeX 检索。
 *
 *   node scripts/test-clips-and-formulas.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { promises as fsp } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-clips-formulas-'))
process.env.DSH_PAPER_WORKBENCH_DATA = root
process.env.PYTHONUTF8 = '1'
process.env.PB_FORCE_SYNTH_SAMPLE = '1'
process.env.PADDLE_OCR_TOKEN = ''

const store = await import('../lib/store.js')
const pdf = await import('../lib/pdf.js')
const clips = await import('../lib/clips.js')
const { createHandler } = await import('../lib/server.js')
const host = await import('../lib/index.js')
const obsidian = await import('../lib/obsidian.js')

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) {
    pass += 1
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''))
  } else {
    fail += 1
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''))
  }
}

async function test(name, fn) {
  try {
    await fn()
    check(name, true)
  } catch (error) {
    check(name, false, error && (error.stack || error.message || String(error)))
  }
}

async function makeSynthPdf(targetPath) {
  const found = await pdf.findPython()
  assert.ok(found && found.python, '需要可用的 Python + PyMuPDF 环境')
  const pyCode = [
    'import sys',
    'try:\n import pymupdf as fitz\nexcept Exception:\n import fitz',
    'doc = fitz.open()',
    'p1 = doc.new_page(width=400, height=500)',
    'p1.insert_text((40, 80), "Attention Is All You Need", fontsize=16)',
    'p1.insert_text((40, 140), "Scaled Dot-Product Attention QK^T softmax", fontsize=11)',
    'p2 = doc.new_page(width=400, height=500)',
    'p2.insert_text((40, 100), "Gradient Update Rule nabla L", fontsize=12)',
    'doc.save(sys.argv[1])',
    'doc.close()',
  ].join('\n')
  const res = spawnSync(found.python, ['-c', pyCode, targetPath], { encoding: 'utf8' })
  assert.equal(res.status, 0, '生成合成 PDF 失败：' + (res.stderr || res.stdout))
}

async function main() {
  const samplePdf = path.join(root, 'synth-math.pdf')
  await makeSynthPdf(samplePdf)

  const { meta } = await store.addPaper({
    id: 'clip-math-paper',
    title: 'Visual Math & Clip Test',
    srcPath: samplePdf,
    storage: 'copy',
    pageCount: 2,
    hasText: true,
  })
  const paperId = meta.id

  // ---- 1) PyMuPDF 真实裁剪 + saveClip + 磁盘落盘 + 研读笔记 [p.N] 回链与 Markdown/Obsidian 安全性
  let firstClip
  let secondClip
  await test('saveClip 真实 PyMuPDF 裁剪落盘并生成安全研读笔记', async () => {
    firstClip = await clips.saveClip({
      id: paperId,
      page: 1,
      bbox: [0.05, 0.1, 0.95, 0.36],
      scale: 2.0,
      caption: '注意力公式 [图1] <!-- bad --> <script>',
      noteTitle: '数学推导笔记 <!-- x -->',
      saveToNote: true,
    })
    assert.match(firstClip.clipId, /^clip-[a-z0-9_-]{8,64}$/)
    assert.equal(firstClip.page, 1)
    assert.equal(firstClip.url, `/paper-workbench/api/clip?id=${paperId}&clipId=${firstClip.clipId}`)
    assert.ok(firstClip.width > 0 && firstClip.height > 0 && firstClip.size > 0)

    const diskPath = store.clipPath(paperId, firstClip.clipId)
    const bytes = await fsp.readFile(diskPath)
    assert.ok(bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC), '磁盘文件应为合法 PNG')

    const metaOnDisk = await store.readClipMeta(paperId, firstClip.clipId)
    assert.ok(metaOnDisk && metaOnDisk.clipId === firstClip.clipId && metaOnDisk.page === 1)

    assert.ok(firstClip.note && firstClip.note.id, '应创建研读笔记')
    assert.ok(firstClip.note.markdown.includes(`[p.1](/paper-workbench/app?paper=${paperId}&page=1)`), '笔记应包含稳定 [p.1] 回链')
    assert.ok(firstClip.note.markdown.includes(firstClip.clipId), '笔记应包含 clipId')
    assert.ok(firstClip.note.markdown.includes(`](${firstClip.url})`), '笔记应包含相对图片链接')
    assert.ok(!firstClip.note.markdown.includes('<!--') && !firstClip.note.markdown.includes('<script>'), '应过滤危险 HTML/注释')
    assert.ok(!/!\[[^\]]*\[/.test(firstClip.note.markdown), 'caption 中的方括号应被清洗')

    // 第二次同 noteTitle 应追加到同一条研读笔记
    secondClip = await clips.saveClip({
      id: paperId,
      page: 2,
      bbox: [0.05, 0.12, 0.9, 0.32],
      noteTitle: '数学推导笔记 <!-- x -->',
      caption: '第2页梯度截图',
      saveToNote: true,
    })
    assert.equal(secondClip.note.id, firstClip.note.id, '同标题应追加到原研读笔记')
    assert.ok(secondClip.note.markdown.includes(firstClip.clipId) && secondClip.note.markdown.includes(secondClip.clipId))
    assert.ok(secondClip.note.markdown.includes(`[p.2](/paper-workbench/app?paper=${paperId}&page=2)`))

    // Obsidian 卡片写入兼容与安全验证 + paper.exportMarkdown 兼容验证
    const kbDir = path.join(root, 'obsidian-kb')
    await fsp.mkdir(path.join(kbDir, '论文'), { recursive: true })
    const cardRes = await obsidian.upsertCard(kbDir, {
      title: 'Visual Math Test',
      sections: { '研读截图': secondClip.note.markdown },
    })
    const cardMd = await fsp.readFile(cardRes.path, 'utf8')
    assert.ok(cardMd.includes('<!-- pb:begin 研读截图 -->') && cardMd.includes('<!-- pb:end 研读截图 -->'))
    assert.ok(cardMd.includes(secondClip.url))

    const api = host.createApi()
    const exported = await api['paper.exportMarkdown']({ id: paperId, includeTrans: false })
    assert.ok(exported.markdown.includes(`[p.1](/paper-workbench/app?paper=${paperId}&page=1)`))
    assert.ok(exported.markdown.includes(secondClip.url))
  })

  await test('saveClip 参数校验与 listClips / deleteClip', async () => {
    await assert.rejects(clips.saveClip({ id: paperId, page: 0, bbox: [0, 0, 0.5, 0.5] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1.5, bbox: [0, 0, 0.5, 0.5] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [0.5, 0.2, 0.5, 0.8] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [0.8, 0.2, 0.2, 0.8] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [-0.1, 0, 0.5, 0.5] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [0, 0, 1.2, 0.5] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [Number.NaN, 0, 0.5, 0.5] }))
    await assert.rejects(clips.saveClip({ id: paperId, page: 1, bbox: [0, 0, 0.5, 0.5], scale: -1 }))

    const listed = await clips.listClips(paperId)
    assert.equal(listed.paperId, paperId)
    assert.equal(listed.clips.length, 2)

    const delTarget = secondClip.clipId
    const delRes = await clips.deleteClip(paperId, delTarget)
    assert.deepEqual(delRes, { paperId, clipId: delTarget, removed: true })
    assert.equal((await store.readClipMeta(paperId, delTarget)), null)
    const delAgain = await clips.deleteClip({ id: paperId, clipId: delTarget })
    assert.equal(delAgain.removed, false)
  })

  await test('store 路径穿越与非法 clipId 拦截', async () => {
    for (const badClipId of ['', '..', '../secret', 'clip-../../etc', 'clip-abc', 'clip-UPPERCASE123', 'clip-bad.png', 'clip-a/b1234567']) {
      assert.throws(() => store.clipPath(paperId, badClipId), /非法|越界/)
    }
    for (const badId of ['', '..', '../escape', 'a/b']) {
      assert.throws(() => store.clipPath(badId, firstClip.clipId), /非法/)
    }
  })

  // ---- 2) HTTP /paper-workbench/api/clip: 200 / HEAD / 304 / 400 / 404 / 401 / 403 / 503
  await test('HTTP /api/clip 200 PNG / HEAD / 304 ETag / 400 防穿越 / 404 / 方法限制', async () => {
    const handler = createHandler({
      prefix: '/paper-workbench',
      appDir: path.resolve('assets/app'),
      api: {},
    })
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    const base = `http://127.0.0.1:${srv.address().port}/paper-workbench`
    try {
      const clipEndpoint = `${base}/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(firstClip.clipId)}`
      const getRes = await fetch(clipEndpoint)
      assert.equal(getRes.status, 200)
      assert.equal(getRes.headers.get('content-type'), 'image/png')
      assert.equal(getRes.headers.get('cache-control'), 'private, max-age=3600')
      const etag = getRes.headers.get('etag')
      assert.ok(etag && !etag.startsWith('W/'), '应返回强 ETag')
      const body = Buffer.from(await getRes.arrayBuffer())
      assert.ok(body.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))

      const headRes = await fetch(clipEndpoint, { method: 'HEAD' })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('content-type'), 'image/png')
      assert.equal(Number(headRes.headers.get('content-length')), body.length)
      assert.equal((await headRes.text()).length, 0, 'HEAD 必须返回空响应体')

      const notMod = await fetch(clipEndpoint, { headers: { 'If-None-Match': etag } })
      assert.equal(notMod.status, 304)
      assert.equal((await notMod.text()).length, 0)

      // 400 非法参数与路径穿越
      for (const badUrl of [
        `${base}/api/clip?id=../etc&clipId=${firstClip.clipId}`,
        `${base}/api/clip?id=${paperId}&clipId=../../secret`,
        `${base}/api/clip?id=${paperId}&clipId=clip-bad`,
        `${base}/api/clip?id=${paperId}&clipId=clip-12345678.png`,
        `${base}/api/clip?id=&clipId=${firstClip.clipId}`,
      ]) {
        const badRes = await fetch(badUrl)
        assert.equal(badRes.status, 400, badUrl)
        await badRes.text()
      }

      // 404 不存在
      const missingRes = await fetch(`${base}/api/clip?id=${paperId}&clipId=clip-missing9999`)
      assert.equal(missingRes.status, 404)
      await missingRes.text()

      // 405 非 GET/HEAD
      const postRes = await fetch(clipEndpoint, { method: 'POST' })
      assert.equal(postRes.status, 405)
      await postRes.text()
    } finally {
      await new Promise((resolve) => srv.close(resolve))
    }
  })

  await test('宿主 connection.requestRejection 门禁拦截 /api/clip (401/403/503)', async () => {
    let connection
    let route
    const ctx = {
      get(name) {
        if (name === 'webServer') return { register(value) { route = value; return () => {} } }
        if (name === 'connection') return connection
      },
      tools: { register: () => () => {} },
      inject: () => {},
      effect(run) { if (typeof run === 'function') run() },
    }
    host.apply(ctx)
    const srv = http.createServer((req, res) => Promise.resolve(route.handler(req, res)))
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    const clipUrlFull = `http://127.0.0.1:${srv.address().port}/paper-workbench/api/clip?id=${paperId}&clipId=${firstClip.clipId}`
    try {
      connection = { requestRejection: () => 401 }
      const r401 = await fetch(clipUrlFull)
      assert.equal(r401.status, 401)
      await r401.text()

      connection = { requestRejection: () => 403 }
      const r403 = await fetch(clipUrlFull)
      assert.equal(r403.status, 403)
      await r403.text()

      connection = undefined
      const r503 = await fetch(clipUrlFull)
      assert.equal(r503.status, 503)
      await r503.text()

      connection = { requestRejection: () => undefined }
      const r200 = await fetch(clipUrlFull)
      assert.equal(r200.status, 200)
      assert.equal(r200.headers.get('content-type'), 'image/png')
      await r200.arrayBuffer()
    } finally {
      await new Promise((resolve) => srv.close(resolve))
    }
  })

  // ---- 3) 回收站恢复保留 clips/，彻底删除清理 clips/
  await test('回收站 restore 保留 clips/ 且 purgeTrash 彻底清除 clips/', async () => {
    await store.removePaper(paperId)
    const trashed = (await store.listTrash()).find((item) => item.id === paperId)
    assert.ok(trashed)
    await assert.rejects(fsp.stat(store.clipsDir(paperId)), { code: 'ENOENT' })

    // 恢复后 clips/ 仍在
    await store.restoreTrash(trashed.name)
    const restoredClip = await store.readClipMeta(paperId, firstClip.clipId)
    assert.ok(restoredClip && restoredClip.clipId === firstClip.clipId)

    // 再次删除并彻底清除（同时模拟残留目录以检验双保险清理）
    await store.removePaper(paperId)
    const trashed2 = (await store.listTrash()).find((item) => item.id === paperId)
    assert.ok(trashed2)
    await fsp.mkdir(store.clipsDir(paperId), { recursive: true })
    await fsp.writeFile(path.join(store.clipsDir(paperId), 'clip-orphan1234.png'), PNG_MAGIC)
    await store.purgeTrash(trashed2.name)
    await assert.rejects(fsp.stat(path.join(store.TRASH_DIR, trashed2.name)), { code: 'ENOENT' })
    await assert.rejects(fsp.stat(store.clipsDir(paperId)), { code: 'ENOENT' })
  })

  // ---- 4) listPaperFormulas 提取与 LaTeX 子串搜索
  await test('listPaperFormulas 提取行间/行内公式并支持大小写不敏感 LaTeX 搜索', async () => {
    const fPaper = await store.addPaper({
      id: 'formula-search-paper',
      title: 'Formula Search Paper',
      pageCount: 2,
      hasText: true,
    })
    const fId = fPaper.meta.id

    await store.writeDoc(fId, {
      version: 1,
      sections: [
        { id: 's1', order: 0, title: 'Scaled Dot-Product Attention', level: 1, page: 1, startParagraph: 0 },
        { id: 's2', order: 1, title: 'Optimization', level: 1, page: 2, startParagraph: 4 },
      ],
      paragraphs: [
        {
          id: 'p0000',
          order: 0,
          page: 1,
          section: 's1',
          kind: 'body',
          text: 'We compute attention weights using queries $Q$ and keys $K$ with dimension $d_k$ (and cost $100 or $5.5).',
          hash: 'aaaa0000aaaa0000',
        },
        {
          id: 'p0001',
          order: 1,
          page: 1,
          section: 's1',
          kind: 'formula',
          blockId: 'blk-f1',
          equationNumber: '(1)',
          latex: '\\mathrm{Attention}(Q, K, V) = \\operatorname{s o f t m a x}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V',
          text: '\\mathrm{Attention}(Q, K, V) = \\operatorname{softmax}(\\frac{QK^T}{\\sqrt{d_k}})V',
          hash: 'bbbb1111bbbb1111',
        },
        {
          id: 'p0002',
          order: 2,
          page: 1,
          section: 's1',
          kind: 'body',
          text: 'Alternatively, inline display \\[E = mc^2\\] and inline \\(\\alpha + \\beta\\) can appear.',
          html: '<p>Alternatively, inline display <span class="para-latex" data-tex="$$E = mc^2$$"></span> and inline <span class="inline-math" data-tex="$\\alpha + \\beta$"></span> and <span class="inline-math" data-tex="$\\gamma_i$"></span> can appear.</p>',
          hash: 'cccc2222cccc2222',
        },
        {
          id: 'p0003',
          order: 3,
          page: 1,
          section: 's1',
          kind: 'body',
          text: 'Block math in body: $$L_{\\text{CE}} = -\\sum_i y_i \\log p_i$$',
          hash: 'dddd3333dddd3333',
        },
        {
          id: 'p0004',
          order: 4,
          page: 2,
          section: 's2',
          kind: 'body',
          text: 'The gradient update uses $\\nabla_{\\theta} \\mathcal{L}(\\theta)$ at each step.',
          hash: 'eeee4444eeee4444',
        },
      ],
    })

    const all = await clips.listPaperFormulas({ id: fId })
    assert.equal(all.paperId, fId)
    assert.equal(all.total, all.matched)
    // Q, K, d_k (3) + Attention formula (1) + E=mc^2 (1) + alpha+beta (1) + gamma_i via data-tex (1) + $$L_CE$$ (1) + nabla (1) = 9
    assert.equal(all.total, 9, '应提取全部行间/行内公式并跳过 $100/$5.5 且不重复计算 html data-tex')

    const attn = all.formulas.find((f) => f.equationNumber === '(1)')
    assert.ok(attn)
    assert.equal(attn.display, true)
    assert.equal(attn.sectionId, 's1')
    assert.equal(attn.sectionTitle, 'Scaled Dot-Product Attention')
    assert.equal(attn.page, 1)
    assert.equal(attn.blockId, 'blk-f1')
    assert.ok(attn.tex.includes('softmax') && attn.tex.includes('QK^T'))
    assert.ok(attn.context.includes('queries') || attn.context.includes('attention'))

    const qkt = await clips.listPaperFormulas({ id: fId, query: 'qk^t' })
    assert.equal(qkt.total, 9)
    assert.equal(qkt.matched, 1)
    assert.equal(qkt.formulas[0].formulaId, attn.formulaId, 'formulaId 跨查询必须稳定一致')

    const soft = await clips.listPaperFormulas({ id: fId, query: 'SOFTMAX' })
    assert.equal(soft.matched, 1)
    assert.equal(soft.formulas[0].formulaId, attn.formulaId)

    const nabla = await clips.listPaperFormulas({ id: fId, query: '\\NABLA' })
    assert.equal(nabla.matched, 1)
    assert.equal(nabla.formulas[0].display, false)
    assert.equal(nabla.formulas[0].sectionId, 's2')
    assert.equal(nabla.formulas[0].sectionTitle, 'Optimization')
    assert.equal(nabla.formulas[0].page, 2)
    assert.ok(nabla.formulas[0].context.includes('gradient update'))

    const gamma = await clips.listPaperFormulas({ id: fId, query: '\\gamma_i' })
    assert.equal(gamma.matched, 1)
    assert.equal(gamma.formulas[0].display, false)

    // doc.json 尚未生成时返回空列表；不存在的论文应报错
    const noDocPaper = await store.addPaper({ id: 'no-doc-yet', title: 'No Doc Paper', pageCount: 1 })
    const emptyRes = await clips.listPaperFormulas({ id: noDocPaper.meta.id })
    assert.deepEqual(emptyRes, { paperId: noDocPaper.meta.id, total: 0, matched: 0, formulas: [] })
    await assert.rejects(clips.listPaperFormulas({ id: 'missing-paper-xyz' }), /不存在/)
  })

  console.log(`\nPASS ${pass} / FAIL ${fail}`)
  if (fail > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('测试失败：', error)
  process.exitCode = 1
}).finally(async () => {
  await store.closeDb()
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
})
