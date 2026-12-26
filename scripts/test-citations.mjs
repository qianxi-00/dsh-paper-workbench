/**
 * lib/citations.js 离线确定性回归测试（零外部网络依赖）。
 *
 * 覆盖：
 *   - 复杂 BibTeX（嵌套花括号、@string 宏与 # 拼接、LaTeX 重音与数学保留、企业作者、注释、畸形容错、往返）
 *   - RIS 解析（全标签、多行续写、畸形告警、往返）
 *   - 5 种引用格式精确断言（bibtex / ris / gbt7714 / apa / ieee）与导出
 *   - Zotero SQLite 只读临时副本安全读取（原文件 mtime/SHA-256 不变、并发写锁可用、临时目录必清理）
 *   - Node < 22.5 缺失 node:sqlite 降级提示（Zotero 抛清晰中文错误，BibTeX/RIS 全功能可用）
 *   - 非法路径 / 非 .sqlite / 畸形数据库拒绝
 *   - importBibEntries 与 importZoteroLibrary 的 dryRun、缺 PDF 处理与去重（DOI/arXiv/路径/SHA-1）
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { childEnvironment } from './loop/env.mjs'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-citations-test-'))
const dataRoot = path.join(tmpRoot, 'data')
process.env.DSH_PAPER_WORKBENCH_DATA = dataRoot

const store = await import('../lib/store.js')
const citations = await import('../lib/citations.js')
const { createApi } = await import('../lib/index.js')

const {
  CITATION_FORMATS,
  decodeLatexText,
  parseBibtex,
  parseRis,
  formatCitation,
  exportCitations,
  readZoteroLibrary,
  importBibEntries,
  importZoteroLibrary,
} = citations

let hasSqlite = false
try {
  const sqliteMod = await import('node:sqlite')
  hasSqlite = typeof sqliteMod?.DatabaseSync === 'function'
} catch {
  hasSqlite = false
}

let passed = 0
let skipped = 0
let failed = 0

function skip(name, reason) {
  skipped += 1
  console.log('SKIP  ' + name + (reason ? ' -> ' + reason : ''))
}

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL  ' + name + ' -> ' + (error && error.stack ? error.stack : String(error)))
  }
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function createSyntheticPdf(filePath, tag) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const buf = Buffer.from(`%PDF-1.4\n% synthetic ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`, 'utf8')
  await fsp.writeFile(filePath, buf)
  return { path: filePath, buf, sha256: sha256Buffer(buf) }
}

async function buildSyntheticZoteroDb(dbFile, storageDir) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
    CREATE TABLE items (
      itemID INTEGER PRIMARY KEY,
      itemTypeID INTEGER NOT NULL,
      dateAdded TEXT,
      dateModified TEXT,
      key TEXT NOT NULL
    );
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
    CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
    CREATE TABLE creators (
      creatorID INTEGER PRIMARY KEY,
      firstName TEXT,
      lastName TEXT,
      fieldMode INTEGER DEFAULT 0
    );
    CREATE TABLE itemCreators (
      itemID INTEGER NOT NULL,
      creatorID INTEGER NOT NULL,
      creatorTypeID INTEGER NOT NULL,
      orderIndex INTEGER NOT NULL
    );
    CREATE TABLE collections (
      collectionID INTEGER PRIMARY KEY,
      collectionName TEXT NOT NULL,
      parentCollectionID INTEGER,
      key TEXT NOT NULL
    );
    CREATE TABLE collectionItems (
      collectionID INTEGER NOT NULL,
      itemID INTEGER NOT NULL,
      orderIndex INTEGER NOT NULL
    );
    CREATE TABLE itemAttachments (
      itemID INTEGER PRIMARY KEY,
      parentItemID INTEGER,
      linkMode INTEGER,
      contentType TEXT,
      path TEXT
    );
    CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL, type INTEGER);
  `)

  const insertType = db.prepare('INSERT INTO itemTypes (itemTypeID, typeName) VALUES (?, ?)')
  insertType.run(1, 'journalArticle')
  insertType.run(2, 'conferencePaper')
  insertType.run(3, 'preprint')
  insertType.run(4, 'attachment')

  const insertField = db.prepare('INSERT INTO fields (fieldID, fieldName) VALUES (?, ?)')
  const fieldNames = [
    'title', 'date', 'DOI', 'url', 'abstractNote',
    'publicationTitle', 'proceedingsTitle', 'volume', 'issue', 'pages', 'extra',
  ]
  fieldNames.forEach((f, idx) => insertField.run(idx + 1, f))

  const insertCreatorType = db.prepare('INSERT INTO creatorTypes (creatorTypeID, creatorType) VALUES (?, ?)')
  insertCreatorType.run(1, 'author')
  insertCreatorType.run(2, 'editor')

  let valId = 1
  const setField = (itemId, fieldId, value) => {
    db.prepare('INSERT INTO itemDataValues (valueID, value) VALUES (?, ?)').run(valId, value)
    db.prepare('INSERT INTO itemData (itemID, fieldID, valueID) VALUES (?, ?, ?)').run(itemId, fieldId, valId)
    valId += 1
  }

  // Item 1: conferencePaper with storage:<key>/<file.pdf>
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(1, 2, 'ITEM0001')
  setField(1, 1, 'Attention Is All You Need')
  setField(1, 2, '2017-06-12')
  setField(1, 3, '10.5555/3295222.3295349')
  setField(1, 7, 'Advances in Neural Information Processing Systems')
  setField(1, 8, '30')
  setField(1, 10, '5998-6008')
  setField(1, 5, 'The dominant sequence transduction models...')

  db.prepare('INSERT INTO creators (creatorID, firstName, lastName, fieldMode) VALUES (?, ?, ?, ?)').run(1, 'Ashish', 'Vaswani', 0)
  db.prepare('INSERT INTO creators (creatorID, firstName, lastName, fieldMode) VALUES (?, ?, ?, ?)').run(2, '', 'Google Brain', 1)
  db.prepare('INSERT INTO itemCreators VALUES (1, 1, 1, 0), (1, 2, 1, 1)').run()

  const pdf1 = await createSyntheticPdf(path.join(storageDir, 'ATTKEY01', 'attention.pdf'), 'zotero-1')
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(101, 4, 'ATTKEY01')
  db.prepare('INSERT INTO itemAttachments VALUES (101, 1, 0, ?, ?)').run('application/pdf', 'storage:ATTKEY01/attention.pdf')

  // Item 2: preprint with storage:<file.pdf> resolved via attachment items.key + WAL commit
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(2, 3, 'ITEM0002')
  setField(2, 1, 'Scaling Laws for Neural Language Models')
  setField(2, 2, '2020')
  setField(2, 4, 'https://arxiv.org/abs/2001.08361')
  setField(2, 11, 'arXiv: 2001.08361')

  db.prepare('INSERT INTO creators (creatorID, firstName, lastName, fieldMode) VALUES (?, ?, ?, ?)').run(3, 'Jared', 'Kaplan', 0)
  db.prepare('INSERT INTO itemCreators VALUES (2, 3, 1, 0)').run()

  const pdf2 = await createSyntheticPdf(path.join(storageDir, 'ATTKEY02', 'scaling.pdf'), 'zotero-2')
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(102, 4, 'ATTKEY02')
  db.prepare('INSERT INTO itemAttachments VALUES (102, 2, 0, ?, ?)').run('application/pdf', 'storage:scaling.pdf')

  // Item 3: journalArticle whose PDF is missing on disk
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(3, 1, 'ITEM0003')
  setField(3, 1, 'Missing Attachment Paper')
  setField(3, 2, '2022')
  setField(3, 3, '10.1000/missing-pdf-2022')
  setField(3, 6, 'Journal of Synthetic Tests')
  db.prepare('INSERT INTO itemCreators VALUES (3, 1, 1, 0)').run()
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(103, 4, 'ATTKEY03')
  db.prepare('INSERT INTO itemAttachments VALUES (103, 3, 0, ?, ?)').run('application/pdf', 'storage:missing.pdf')

  // Item 4: deleted item (must be excluded)
  db.prepare('INSERT INTO items (itemID, itemTypeID, key) VALUES (?, ?, ?)').run(4, 1, 'ITEM0004')
  setField(4, 1, 'Deleted Trash Paper')
  db.prepare('INSERT INTO deletedItems VALUES (4)').run()

  // Collections & Tags
  db.prepare('INSERT INTO collections VALUES (?, ?, ?, ?)').run(10, 'Transformers', null, 'COL001')
  db.prepare('INSERT INTO collections VALUES (?, ?, ?, ?)').run(11, 'Scaling', null, 'COL002')
  db.prepare('INSERT INTO collectionItems VALUES (10, 1, 0), (11, 2, 0), (11, 3, 1)').run()
  db.prepare('INSERT INTO tags VALUES (1, ?)').run('nlp')
  db.prepare('INSERT INTO itemTags VALUES (1, 1, 0)').run()

  // Keep WAL active with an uncheckpointed write so copy tests WAL too
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  db.prepare('INSERT INTO tags VALUES (2, ?)').run('attention')
  db.prepare('INSERT INTO itemTags VALUES (1, 2, 0)').run()

  return { db, pdf1, pdf2 }
}

// 只把 ID 交给新进程，导出必须从磁盘恢复书目信息。
function coldCitations(ids) {
  const script = `
    import assert from 'node:assert/strict'
    import { readFile } from 'node:fs/promises'
    import { createApi } from './lib/index.js'
    import { paperFile } from './lib/store.js'
    import { CITATION_FORMATS } from './lib/citations.js'
    const api = createApi()
    const { items } = await api['library.list']()
    const results = []
    for (const id of process.argv.slice(1)) {
      const meta = JSON.parse(await readFile(paperFile(id, 'meta.json'), 'utf8'))
      assert.deepEqual(items.find(item => item.id === id), meta)
      const formats = {}
      for (const format of CITATION_FORMATS) {
        const result = await api['citations.export']({ ids: [id], format })
        assert.equal(result.count, 1)
        formats[format] = result.text
      }
      results.push({ meta, formats })
    }
    console.log(JSON.stringify(results))
  `
  const env = { ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: dataRoot, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' }
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, ...ids], {
    cwd: new URL('../', import.meta.url), env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  }))
}

function checkBibliography(item, cold, expected) {
  assert.deepEqual(cold.meta, item.meta)
  const bib = parseBibtex(cold.formats.bibtex)
  const ris = parseRis(cold.formats.ris)
  for (const parsed of [bib, ris]) {
    assert.deepEqual(parsed.warnings, [])
    assert.equal(parsed.entries.length, 1)
  }
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(item.meta[key], value, '入库 ' + key)
    assert.equal(bib.entries[0][key], value, 'BibTeX ' + key)
    assert.equal(ris.entries[0][key], value, 'RIS ' + key)
  }
}

async function main() {
  // 1. 复杂 BibTeX 解析（嵌套花括号、@string + #、LaTeX 重音、企业作者、注释、畸形容错）
  await test('parseBibtex 支持嵌套花括号、@string/# 拼接、LaTeX 重音、企业作者、注释与畸形告警', () => {
    const bib = `
% leading comment with @fake{ignored}
@preamble{"\\newcommand{\\noop}[1]{}"}
@comment{unmatched quote " should not break parser}

@string{proc = "Proceedings of "}
@string{icml = proc # "ICML"}

@inproceedings{vaswani2017attention,
  title = {{Attention} Is {All You Need}: A Study on {\\aa}lpha, \\'e, \\"u, \\~n, \\c{c}, \\\`a, \\^o -- with --- dashes and $O(n \\log n)$},
  author = {Vaswani, Ashish and {OpenAI Research} and {Weights and Biases} and M\\"uller, Hans-J\\"urgen},
  booktitle = icml,
  year = 2017,
  volume = {30},
  pages = {5998--6008},
  doi = {https://doi.org/10.5555/3295222.3295349},
  url = {https://arxiv.org/abs/1706.03762},
  keywords = {attention, transformer, nlp},
  file = {Full Text PDF:C\\:\\\\papers\\\\attention.pdf:application/pdf}
}

@article{broken_field_entry,
  title = {Partial Valid Title},
  broken_without_equals,
  year = 2023
}

@article{unclosed_entry,
  title = {Never Closed
`
    const res = parseBibtex(bib)
    assert.equal(res.entries.length, 2)
    assert.ok(res.warnings.length >= 2, '应收集畸形条目与缺失等号告警')

    const first = res.entries[0]
    assert.equal(first.citekey, 'vaswani2017attention')
    assert.equal(first.entryType, 'inproceedings')
    assert.equal(first.booktitle, 'Proceedings of ICML')
    assert.equal(first.venue, 'Proceedings of ICML')
    assert.equal(first.year, '2017')
    assert.equal(first.pages, '5998-6008')
    assert.equal(first.doi, '10.5555/3295222.3295349')
    assert.equal(first.arxivId, '1706.03762')
    assert.deepEqual(first.keywords, ['attention', 'transformer', 'nlp'])
    assert.equal(first.pdfPath, 'C:\\papers\\attention.pdf')

    assert.ok(first.title.includes('Attention Is All You Need'))
    assert.ok(first.title.includes('ålpha, é, ü, ñ, ç, à, ô'))
    assert.ok(first.title.includes('– with — dashes'))
    assert.ok(first.title.includes('$O(n \\log n)$'), '数学公式花括号应保留')

    assert.deepEqual(first.authors, [
      'Ashish Vaswani',
      'OpenAI Research',
      'Weights and Biases',
      'Hans-Jürgen Müller',
    ])

    assert.equal(res.entries[1].title, 'Partial Valid Title')
    assert.equal(res.entries[1].year, '2023')

    // LaTeX decode standalone edge checks
    assert.equal(decodeLatexText("{\\aa} {\\'e} {\\\"u} {\\~n} {\\c{c}} {\\`a} {\\^o}"), 'å é ü ñ ç à ô')
  })

  // 2. BibTeX 往返一致性
  await test('BibTeX parse -> formatCitation -> parse 往返保持核心字段一致', () => {
    const meta = {
      title: 'BERT: Pre-training & Deep Transformers',
      authors: ['Jacob Devlin', 'Ming-Wei Chang', 'OpenAI Research'],
      year: '2019',
      entryType: 'inproceedings',
      booktitle: 'NAACL-HLT',
      pages: '4171-4186',
      doi: '10.18653/v1/N19-1423',
      url: 'https://aclanthology.org/N19-1423',
      keywords: ['bert', 'pretraining'],
    }
    const bibText = formatCitation(meta, 'bibtex')
    const reparsed = parseBibtex(bibText)
    assert.equal(reparsed.warnings.length, 0)
    assert.equal(reparsed.entries.length, 1)
    const e = reparsed.entries[0]
    assert.equal(e.title, meta.title)
    assert.deepEqual(e.authors, meta.authors)
    assert.equal(e.year, meta.year)
    assert.equal(e.booktitle, meta.booktitle)
    assert.equal(e.pages, meta.pages)
    assert.equal(e.doi, meta.doi)
    assert.equal(e.url, meta.url)
    assert.deepEqual(e.keywords, meta.keywords)
  })

  // 3. RIS 解析、多行续写、畸形告警与往返
  await test('parseRis 支持全标签、多行续写、畸形记录告警与往返', () => {
    const ris = [
      'OR  - orphan before TY',
      'TY  - JOUR',
      'T1  - Deep Residual Learning for',
      '      Image Recognition',
      'AU  - He, Kaiming',
      'A1  - Zhang, Xiangyu',
      'PY  - 2016/06/01/',
      'JF  - IEEE Transactions on Pattern Analysis',
      'VL  - 38',
      'IS  - 4',
      'SP  - 770',
      'EP  - 778',
      'DO  - 10.1109/CVPR.2016.90',
      'AB  - Deeper neural networks are more',
      '      difficult to train.',
      'KW  - resnet',
      'KW  - vision',
      'L1  - /tmp/papers/resnet.pdf',
      'UR  - https://arxiv.org/abs/1512.03385',
      'ER  - ',
      'TY  - CONF',
      'TI  - Missing ER Record',
      'AU  - Doe, Jane',
      'PY  - 2021',
    ].join('\n')

    const res = parseRis(ris)
    assert.equal(res.entries.length, 2)
    assert.ok(res.warnings.length >= 2, '应报告孤立标签与缺失 ER 告警')

    const first = res.entries[0]
    assert.equal(first.entryType, 'article')
    assert.equal(first.title, 'Deep Residual Learning for Image Recognition')
    assert.deepEqual(first.authors, ['Kaiming He', 'Xiangyu Zhang'])
    assert.equal(first.year, '2016')
    assert.equal(first.journal, 'IEEE Transactions on Pattern Analysis')
    assert.equal(first.volume, '38')
    assert.equal(first.number, '4')
    assert.equal(first.pages, '770-778')
    assert.equal(first.doi, '10.1109/CVPR.2016.90')
    assert.equal(first.arxivId, '1512.03385')
    assert.equal(first.abstract, 'Deeper neural networks are more difficult to train.')
    assert.deepEqual(first.keywords, ['resnet', 'vision'])
    assert.equal(first.pdfPath, '/tmp/papers/resnet.pdf')

    // Roundtrip RIS
    const exportedRis = formatCitation(first, 'ris')
    const reparsed = parseRis(exportedRis)
    assert.equal(reparsed.warnings.length, 0)
    assert.equal(reparsed.entries[0].title, first.title)
    assert.deepEqual(reparsed.entries[0].authors, first.authors)
    assert.equal(reparsed.entries[0].pages, first.pages)
    assert.equal(reparsed.entries[0].doi, first.doi)
  })

  // 4. 5 种引用格式精确断言
  await test('formatCitation 精确输出 bibtex / ris / gbt7714 / apa / ieee 5 种格式', () => {
    assert.deepEqual([...CITATION_FORMATS], ['bibtex', 'ris', 'gbt7714', 'apa', 'ieee'])

    const journalMeta = {
      title: 'Attention Is All You Need',
      authors: ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', 'Jakob Uszkoreit'],
      year: '2017',
      entryType: 'article',
      journal: 'Journal of Machine Learning',
      volume: '30',
      number: '2',
      pages: '5998-6008',
      doi: '10.5555/3295222.3295349',
    }

    const bib = formatCitation(journalMeta, 'bibtex')
    assert.ok(bib.startsWith('@article{vaswani2017attention,'))
    assert.ok(bib.includes('author = {Ashish Vaswani and Noam Shazeer and Niki Parmar and Jakob Uszkoreit}'))
    assert.ok(bib.includes('pages = {5998--6008}'))

    const ris = formatCitation(journalMeta, 'ris')
    assert.ok(ris.startsWith('TY  - JOUR\n'))
    assert.ok(ris.includes('AU  - Vaswani, Ashish\n'))
    assert.ok(ris.includes('SP  - 5998\nEP  - 6008\n'))
    assert.ok(ris.endsWith('ER  - '))

    const gbt = formatCitation(journalMeta, 'gbt7714')
    assert.equal(
      gbt,
      'VASWANI A, SHAZEER N, PARMAR N, et al. Attention Is All You Need[J]. Journal of Machine Learning, 2017, 30(2): 5998-6008. DOI:10.5555/3295222.3295349.',
    )

    const apa = formatCitation(journalMeta, 'apa')
    assert.equal(
      apa,
      'Vaswani, A., Shazeer, N., Parmar, N., & Uszkoreit, J. (2017). Attention Is All You Need. Journal of Machine Learning, 30(2), 5998-6008. https://doi.org/10.5555/3295222.3295349',
    )

    const ieee = formatCitation(journalMeta, 'ieee')
    assert.equal(
      ieee,
      'A. Vaswani, N. Shazeer, N. Parmar, and J. Uszkoreit, "Attention Is All You Need," Journal of Machine Learning, vol. 30, no. 2, pp. 5998-6008, 2017. doi: 10.5555/3295222.3295349.',
    )

    // >6 authors IEEE et al. & CJK GB/T 7714 等
    const manyIeee = formatCitation({
      title: 'Seven Authors Paper',
      authors: ['A One', 'B Two', 'C Three', 'D Four', 'E Five', 'F Six', 'G Seven'],
      year: '2024',
      venue: 'ICLR',
    }, 'ieee')
    assert.ok(manyIeee.startsWith('A. One et al., "Seven Authors Paper," in ICLR, 2024.'))

    const cjkGbt = formatCitation({
      title: '大语言模型综述',
      authors: ['张三', '李四', '王五', '赵六'],
      year: '2024',
      journal: '计算机学报',
      volume: '47',
      number: '1',
      pages: '1-20',
    }, 'gbt7714')
    assert.equal(cjkGbt, '张三, 李四, 王五, 等. 大语言模型综述[J]. 计算机学报, 2024, 47(1): 1-20.')

    assert.throws(() => formatCitation(journalMeta, 'chicago'), /不支持的引用格式/)
    assert.throws(() => formatCitation(null, 'apa'), /元数据必须是对象/)
  })

  // 5. Zotero SQLite 只读安全读取（锁占用 + SHA-256/mtime 不变 + 临时目录清理）
  if (hasSqlite) {
    await test('readZoteroLibrary 复制到临时副本只读打开，原文件字节与 mtime 不变且支持并发写锁', async () => {
      const zDir = path.join(tmpRoot, 'zotero-profile')
      const storageDir = path.join(zDir, 'storage')
      await fsp.mkdir(storageDir, { recursive: true })
      const dbFile = path.join(zDir, 'zotero.sqlite')

      const { db, pdf1, pdf2 } = await buildSyntheticZoteroDb(dbFile, storageDir)
      try {
        // 让另一个连接持有一个活跃的 BEGIN IMMEDIATE 写锁
        db.exec("BEGIN IMMEDIATE; INSERT INTO tags VALUES (99, 'uncommitted-lock');")

        const beforeStat = await fsp.stat(dbFile)
        const beforeSha = sha256Buffer(await fsp.readFile(dbFile))

        const res = await readZoteroLibrary(dbFile)
        assert.equal(res.entries.length, 3, '应排除 deletedItems 中的第 4 条')
        assert.equal(res.collections.length, 2)

        assert.equal(res.entries[0].title, 'Attention Is All You Need')
        assert.deepEqual(res.entries[0].authors, ['Ashish Vaswani', 'Google Brain'])
        assert.equal(res.entries[0].pdfPath, pdf1.path)
        assert.deepEqual(res.entries[0].keywords, ['nlp', 'attention'])
        assert.deepEqual(res.entries[0].collection, ['Transformers'])

        assert.equal(res.entries[1].title, 'Scaling Laws for Neural Language Models')
        assert.equal(res.entries[1].arxivId, '2001.08361')
        assert.equal(res.entries[1].pdfPath, pdf2.path)

        // 原文件 mtime 与内容 SHA-256 必须纹丝不动
        const afterStat = await fsp.stat(dbFile)
        const afterSha = sha256Buffer(await fsp.readFile(dbFile))
        assert.equal(afterSha, beforeSha)
        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs)

        // 集合过滤与 limit
        const filtered = await readZoteroLibrary(dbFile, { collections: 'Scaling', limit: 1 })
        assert.equal(filtered.entries.length, 1)
        assert.equal(filtered.entries[0].title, 'Scaling Laws for Neural Language Models')

        // 验证 os.tmpdir() 中没有残留 pb-zotero-copy-* 临时目录
        const tmpEntries = await fsp.readdir(os.tmpdir())
        assert.equal(tmpEntries.some((n) => n.startsWith('pb-zotero-copy-')), false)
      } finally {
        try { db.exec('ROLLBACK;') } catch {}
        db.close()
      }
    })
  } else {
    skip('readZoteroLibrary 复制到临时副本只读打开，原文件字节与 mtime 不变且支持并发写锁', '当前 Node 缺少 node:sqlite')
  }

  // 6. Node < 22.5 降级模拟与非法路径/非 SQLite 拒绝
  await test('Node < 22.5 缺失 node:sqlite 抛清晰中文错误且 BibTeX/RIS 不受影响；非法路径被拒绝', async () => {
    const zDb = path.join(tmpRoot, 'zotero-profile', 'zotero.sqlite')
    if (!hasSqlite) {
      await fsp.mkdir(path.dirname(zDb), { recursive: true })
      await fsp.writeFile(zDb, 'SQLite format 3\0synthetic-node20-placeholder')
    }
    process.env.PB_CITATIONS_DISABLE_SQLITE = '1'
    try {
      await assert.rejects(
        () => readZoteroLibrary(zDb),
        (err) => /Node\.js >= 22\.5/.test(err.message) && /BibTeX/.test(err.message),
      )
      // BibTeX 与 RIS 仍 100% 正常工作
      assert.equal(parseBibtex('@misc{k, title={Works on Node 20}, year={2020}}').entries.length, 1)
      assert.equal(parseRis('TY  - GEN\nTI  - Works\nER  - ').entries.length, 1)
    } finally {
      delete process.env.PB_CITATIONS_DISABLE_SQLITE
    }

    // 路径穿越、目录、非法后缀、不存在、空文件、非 Zotero SQLite
    await assert.rejects(() => readZoteroLibrary(''), /不能为空/)
    await assert.rejects(() => readZoteroLibrary('../secret/zotero.sqlite'), /路径穿越/)
    await assert.rejects(() => readZoteroLibrary(tmpRoot), /扩展名必须为 \.sqlite/)
    const badExt = path.join(tmpRoot, 'not-sqlite.db')
    await fsp.writeFile(badExt, 'hello')
    await assert.rejects(() => readZoteroLibrary(badExt), /扩展名必须为 \.sqlite/)

    const missingSqlite = path.join(tmpRoot, 'missing.sqlite')
    await assert.rejects(() => readZoteroLibrary(missingSqlite), /找不到/)

    const emptySqlite = path.join(tmpRoot, 'empty.sqlite')
    await fsp.writeFile(emptySqlite, '')
    await assert.rejects(() => readZoteroLibrary(emptySqlite), /为空/)

    const nonZotero = path.join(tmpRoot, 'random.sqlite')
    if (hasSqlite) {
      const { DatabaseSync } = await import('node:sqlite')
      const rdb = new DatabaseSync(nonZotero)
      rdb.exec('CREATE TABLE foo (id INTEGER PRIMARY KEY);')
      rdb.close()
      await assert.rejects(() => readZoteroLibrary(nonZotero), /不是有效的 Zotero 数据库/)
    } else {
      await fsp.writeFile(nonZotero, 'SQLite format 3\0non-zotero')
      await assert.rejects(
        () => readZoteroLibrary(nonZotero),
        (err) => /Node\.js >= 22\.5/.test(err.message) && /BibTeX/.test(err.message),
      )
    }

    // 异常退出后也必须清理临时目录
    const tmpEntries = await fsp.readdir(os.tmpdir())
    assert.equal(tmpEntries.some((n) => n.startsWith('pb-zotero-copy-')), false)
  })

  // 7. importBibEntries & exportCitations（dryRun、缺 PDF、去重、原 PDF 不被覆盖）
  await test('importBibEntries 与 exportCitations 正确执行 dryRun、去重并保护原始 PDF', async () => {
    const srcPdf = await createSyntheticPdf(path.join(tmpRoot, 'pdfs', 'paper-a.pdf'), 'paper-a')
    const dupContentPdf = path.join(tmpRoot, 'pdfs', 'paper-a-renamed.pdf')
    await fsp.copyFile(srcPdf.path, dupContentPdf)

    const bibInput = `
@article{paper_a,
  title = {Paper A With Local PDF},
  author = {Alice Smith and Bob Jones},
  year = {2024},
  journal = {Nature Machine Intelligence},
  doi = {10.1038/s42256-024-00001},
  file = {PDF:${srcPdf.path.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}
}
@article{paper_a_dup_content,
  title = {Paper A Renamed Copy},
  author = {Alice Smith},
  year = {2024},
  file = {PDF:${dupContentPdf.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}
}
@misc{paper_no_pdf,
  title = {Paper Without PDF},
  author = {Carol Wu},
  year = {2023},
  eprint = {2301.00001},
  archivePrefix = {arXiv}
}
`
    // dryRun 不写库
    const dry = await importBibEntries(store, { text: bibInput, format: 'bibtex', topic: 'agents', dryRun: true })
    assert.equal(dry.imported, 1)
    assert.equal(dry.duplicates, 1)
    assert.equal(dry.skipped, 1)
    assert.equal((await store.listPapers()).length, 0)

    // 实际导入
    const real = await importBibEntries(store, { text: bibInput, format: 'bibtex', topic: 'agents' })
    assert.equal(real.imported, 1)
    assert.equal(real.duplicates, 1)
    assert.equal(real.skipped, 1)
    assert.equal((await store.listPapers()).length, 1)

    // 原始 PDF 字节未变
    assert.equal(sha256Buffer(await fsp.readFile(srcPdf.path)), srcPdf.sha256)

    // allowMetadataOnly 导入无 PDF 条目，随后再次导入应按 arXivId 去重
    const metaOnly = await importBibEntries(store, { text: bibInput, format: 'bibtex', allowMetadataOnly: true })
    assert.equal(metaOnly.imported, 1)
    assert.equal(metaOnly.duplicates, 2)
    assert.equal(metaOnly.skipped, 0)
    const arxivDup = await importBibEntries(store, {
      text: '@misc{again, title={Renamed preprint}, eprint={2301.00001}}', format: 'bibtex', allowMetadataOnly: true,
    })
    assert.equal(arxivDup.duplicates, 1)
    assert.equal(arxivDup.imported, 0)

    const exportedAll = await exportCitations(store, { format: 'bibtex' })
    assert.equal(exportedAll.count, 2)
    assert.ok(exportedAll.text.includes('Paper A With Local PDF'))
    assert.ok(exportedAll.text.includes('Paper Without PDF'))

    const firstId = real.items.find((i) => i.status === 'imported').paperId
    const exportedOne = await exportCitations(store, { ids: [firstId], format: 'apa' })
    assert.equal(exportedOne.count, 1)
    assert.ok(exportedOne.text.includes('Smith, A., & Jones, B. (2024).'))

    assert.equal((await exportCitations(store, { ids: [], format: 'ris' })).count, 0)

    // 校验本地 PDF 路径安全边界：拒绝相对路径、.. 路径穿越、非 %PDF- 假 PDF 与符号链接
    const fakePdf = path.join(tmpRoot, 'pdfs', 'not-a-pdf.pdf')
    await fsp.writeFile(fakePdf, 'SECRET_KEY=top-secret-plain-text', 'utf8')
    const secBib = `
@misc{rel_path,
  title = {Relative Path Paper},
  year = {2025},
  file = {PDF:../secret/leak.pdf:application/pdf}
}
@misc{fake_pdf,
  title = {Fake Header PDF},
  year = {2025},
  file = {PDF:${fakePdf.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}
}
`
    const secRes = await importBibEntries(store, { text: secBib, format: 'bibtex' })
    assert.equal(secRes.imported, 0)
    assert.equal(secRes.skipped, 2)
    assert.ok(secRes.warnings.some((w) => /路径穿越/.test(w)))
    assert.ok(secRes.warnings.some((w) => /%PDF-/.test(w)))

    const symPdf = path.join(tmpRoot, 'pdfs', 'symlink-secret.pdf')
    let symlinkCreated = false
    try {
      await fsp.symlink(srcPdf.path, symPdf)
      symlinkCreated = true
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) throw err
    }
    if (symlinkCreated) {
      const symBib = `@misc{sym_pdf, title={Symlink PDF}, year={2025}, file={PDF:${symPdf.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}}`
      const symRes = await importBibEntries(store, { text: symBib, format: 'bibtex' })
      assert.equal(symRes.imported, 0)
      assert.equal(symRes.skipped, 1)
      assert.ok(symRes.warnings.some((w) => /符号链接/.test(w)))
    }
  })

  // 8. importZoteroLibrary（dryRun + 真实导入 + 缺 PDF 统计 + 与 BibTeX 去重）
  if (hasSqlite) {
    await test('importZoteroLibrary 支持 dryRun、缺 PDF 统计与跨导入源 DOI 去重', async () => {
      const zDb = path.join(tmpRoot, 'zotero-profile', 'zotero.sqlite')
      const dry = await importZoteroLibrary(store, { dbPath: zDb, dryRun: true })
      assert.equal(dry.imported, 2)
      assert.equal(dry.duplicates, 0)
      assert.equal(dry.missingPdf, 1)
      assert.equal((await store.listPapers()).length, 2)

      const real = await importZoteroLibrary(store, { dbPath: zDb })
      assert.equal(real.imported, 2)
      assert.equal(real.duplicates, 0)
      assert.equal(real.missingPdf, 1)
      assert.equal((await store.listPapers()).length, 4)

      // 重复导入同一 Zotero 库，全部命中去重（含前两条重复 + 1 条缺 PDF）
      const again = await importZoteroLibrary(store, { dbPath: zDb })
      assert.equal(again.imported, 0)
      assert.equal(again.duplicates, 2)
      assert.equal(again.missingPdf, 1)

      // allowMetadataOnly 允许补齐缺失 PDF 的第 3 条
      const withMissing = await importZoteroLibrary(store, { dbPath: zDb, allowMetadataOnly: true })
      assert.equal(withMissing.imported, 1)
      assert.equal(withMissing.duplicates, 2)
      assert.equal(withMissing.missingPdf, 0)
    })
  } else {
    skip('importZoteroLibrary 支持 dryRun、缺 PDF 统计与跨导入源 DOI 去重', '当前 Node 缺少 node:sqlite')
  }

  // 9. P2-12: BibTeX / Zotero 本地 PDF 条目复用 importOne 钩子（copy 策略、零 Token 自动分类、dryRun 与纯元数据契约不变）
  await test('importBibEntries 与 citations.importBib 本地 PDF 复用 importOne（copy 策略 + 自动分类），纯元数据直写不变', async () => {
    const hookPdf = await createSyntheticPdf(path.join(tmpRoot, 'pdfs', 'hook-flash-attn.pdf'), 'hook-flash-attn')
    const bibHook = `
@article{hook_pdf_paper,
  title = {FlashAttention-3: Fast and Accurate Attention with Asynchrony},
  author = {Jay Shah},
  year = {2024},
  doi = {10.5555/hook-fa3-2024},
  file = {PDF:${hookPdf.path.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}
}
@misc{hook_meta_only,
  title = {Metadata Only Hook Paper 2026},
  author = {Dana Lee},
  year = {2026},
  doi = {10.5555/hook-meta-only-2026}
}
`
    // 1) dryRun 不调用 importPaper 回调
    let hookCalledOnDryRun = 0
    const dryRes = await importBibEntries(store, {
      text: bibHook,
      format: 'bibtex',
      dryRun: true,
      allowMetadataOnly: true,
      importPaper: async () => {
        hookCalledOnDryRun += 1
        throw new Error('dryRun 不应触发 importPaper')
      },
    })
    assert.equal(hookCalledOnDryRun, 0)
    assert.equal(dryRes.imported, 2)

    // 2) 通过 createApi().['citations.importBib']：配置 storage='copy'，无显式 topic
    const prevCfg = await store.getConfig()
    await store.setConfig({ storage: 'copy' })
    try {
      const api = createApi()
      const res = await api['citations.importBib']({
        text: bibHook,
        format: 'bibtex',
        allowMetadataOnly: true,
      })
      assert.equal(res.imported, 2)
      assert.equal(res.duplicates, 0)
      assert.equal(res.skipped, 0)

      const pdfItem = res.items.find((it) => it.reason === 'pdf')
      const metaItem = res.items.find((it) => it.reason === 'metadata_only')
      assert.ok(pdfItem && pdfItem.meta, '应导入本地 PDF 条目')
      assert.ok(metaItem && metaItem.meta, '纯元数据条目应走原有直写路径')

      // 本地 PDF 条目由 importOne 处理：遵循 config.storage='copy'，复制到库内副本，保留 originPath
      assert.equal(pdfItem.meta.storage, 'copy', '本地 PDF 条目应遵循 config.storage=copy')
      assert.equal(path.resolve(pdfItem.meta.originPath), path.resolve(hookPdf.path))
      assert.notEqual(path.resolve(pdfItem.meta.srcPath), path.resolve(hookPdf.path))
      assert.ok(await fsp.stat(pdfItem.meta.srcPath).then((s) => s.isFile()).catch(() => false), 'copy 模式下库内 paper.pdf 应存在')

      // 第一层零 Token 规则自动分类应生效（未显式传 topic）
      assert.ok(
        Array.isArray(pdfItem.meta.topics) && pdfItem.meta.topics.length > 0,
        '本地 PDF 条目应通过 importOne 获得第一层零 Token 规则自动分类',
      )

      // 原始 PDF 字节保持不变
      assert.equal(sha256Buffer(await fsp.readFile(hookPdf.path)), hookPdf.sha256)

      // 再次导入全部去重（不破坏去重契约）
      const dupRes = await api['citations.importBib']({
        text: bibHook,
        format: 'bibtex',
        allowMetadataOnly: true,
      })
      assert.equal(dupRes.imported, 0)
      assert.equal(dupRes.duplicates, 2)
    } finally {
      await store.setConfig({ storage: prevCfg && prevCfg.storage ? prevCfg.storage : 'link' }).catch(() => {})
    }
  })

  await test('纯元数据导入经独立进程冷读，五种导出保留期刊卷期页和书籍出版社', async () => {
    const api = createApi()
    const bib = {
      format: 'bibtex',
      text: `@article{study, title={Synthetic Journal Study}, author={Smith, Alice}, year={2025},
        journal={Journal of Synthetic Studies}, volume={42}, number={7}, pages={101--119}, doi={10.5555/open121.journal}}
        @book{book, title={Synthetic Book Study}, author={Jones, Bob}, year={2025}, publisher={Synthetic Press}, doi={10.5555/open121.book}}`,
    }
    const ris = {
      format: 'ris',
      text: ['TY  - JOUR', 'TI  - Synthetic RIS Study', 'AU  - Doe, Jane', 'PY  - 2024', 'JF  - RIS Journal',
        'VL  - 23', 'IS  - 4', 'SP  - 211', 'EP  - 229', 'DO  - 10.5555/open121.ris', 'ER  - '].join('\n'),
    }
    const before = await fsp.readFile(store.INDEX_FILE)
    const dirs = await fsp.readdir(store.PAPERS_DIR)
    for (const input of [bib, ris]) {
      const rejected = await api['citations.importBib'](input)
      assert.equal(rejected.imported, 0)
      assert.equal(rejected.skipped, input === bib ? 2 : 1)
      const dry = await api['citations.importBib']({ ...input, dryRun: true, allowMetadataOnly: true })
      assert.equal(dry.imported, rejected.skipped)
    }
    assert.deepEqual(await fsp.readFile(store.INDEX_FILE), before)
    assert.deepEqual(await fsp.readdir(store.PAPERS_DIR), dirs)
    const added = await api['citations.importBib']({ ...bib, allowMetadataOnly: true })
    const other = await api['citations.importBib']({ ...ris, allowMetadataOnly: true })
    assert.equal(added.imported, 2)
    assert.equal(other.imported, 1)
    const retry = await api['citations.importBib']({ ...bib, text: bib.text.replace('42', '99'), allowMetadataOnly: true })
    assert.equal(retry.imported, 0)
    assert.equal(retry.duplicates, 2)
    const [journal, book] = added.items
    const [risJournal] = other.items
    const [coldJournal, coldRis, coldBook] = coldCitations([journal.paperId, risJournal.paperId, book.paperId])
    const journals = [
      [journal, coldJournal, { journal: 'Journal of Synthetic Studies', volume: '42', number: '7', pages: '101-119' }],
      [risJournal, coldRis, { journal: 'RIS Journal', volume: '23', number: '4', pages: '211-229' }],
    ]
    for (const [item, cold, fields] of journals) {
      checkBibliography(item, cold, { entryType: 'article', ...fields })
      const { journal, volume, number, pages } = fields
      const { gbt7714, apa, ieee } = cold.formats
      assert.ok(gbt7714.includes(`[J]. ${journal},`) && gbt7714.includes(`${volume}(${number}): ${pages}`))
      assert.ok(apa.includes(`${journal}, ${volume}(${number}), ${pages}`))
      assert.ok(ieee.includes(`${journal}, vol. ${volume}, no. ${number}, pp. ${pages}`))
    }
    checkBibliography(book, coldBook, { entryType: 'book', publisher: 'Synthetic Press' })
    const formats = coldBook.formats
    assert.doesNotMatch(formats.bibtex, /\b(journal|howpublished)\s*=/)
    assert.doesNotMatch(formats.ris, /^(JO|JF|JA)  -/m)
    assert.match(formats.gbt7714, /\[M\]\. Synthetic Press/)
    assert.match(formats.apa, /Synthetic Press\./)
    assert.match(formats.ieee, /Synthetic Press, 2025/)
  })

  await test('本地 PDF 导入保留会议书目，独立冷读与相邻页预取区分出版页码和 PDF 页数', async () => {
    const pdf = await import('../lib/pdf.js')
    const interpreter = await pdf.findPython()
    assert.ok(interpreter?.python, '需要 Python 与 PyMuPDF 生成两页 PDF 并验证预取')
    const src = path.join(tmpRoot, 'conference.pdf')
    const generate = [
      'import sys',
      'try:\n import pymupdf as fitz\nexcept ImportError:\n import fitz',
      'doc = fitz.open()',
      'doc.new_page()',
      'doc.new_page()',
      'doc.save(sys.argv[1])',
    ].join('\n')
    execFileSync(interpreter.python, ['-c', generate, src], { windowsHide: true, env: { ...childEnvironment({}), PYTHONUTF8: '1' } })
    const original = await fsp.readFile(src)
    const api = createApi()
    const added = await api['citations.importBib']({
      format: 'bibtex',
      text: `@inproceedings{local, title={Local Proceedings Paper}, year={2025}, booktitle={Sample Proceedings},
        publisher={Proceedings Press}, volume={3}, number={2}, pages={301--314}, file={PDF:${src.replace(/\\/g, '\\\\').replace(':', '\\:')}:application/pdf}}`,
    })
    assert.equal(added.imported, 1)
    const [item] = added.items
    const id = item.paperId
    assert.equal(item.reason, 'pdf')
    assert.equal(item.meta.pageCount, 2)
    assert.equal(store.pdfPageCount(item.meta), 2)
    assert.equal(store.pdfPageCount({ entryType: 'article', pages: '101' }), 0)
    assert.equal(store.pdfPageCount({ pages: 12 }), 12)
    assert.equal(store.pdfPageCount({ pages: '12' }), 12)
    const [cold] = coldCitations([id])
    checkBibliography(item, cold, {
      entryType: 'inproceedings', booktitle: 'Sample Proceedings', publisher: 'Proceedings Press', volume: '3', number: '2', pages: '301-314',
    })
    // 模拟首次扫描未能读出总页数，随后 PDF 已可正常渲染。
    const unscanned = await store.updateMeta(id, { pageCount: 0 })
    assert.equal(unscanned.pages, '301-314')
    assert.equal(store.pdfPageCount(unscanned), 0)
    await api.pageImage({ id, page: 1, scale: 1 })
    const neighbor = path.join(store.PAGES_DIR, id, 'p2@1.png')
    const deadline = Date.now() + 10000
    while (Date.now() < deadline && !(await fsp.stat(neighbor).catch(() => null))?.size) await delay(50)
    assert.ok((await fsp.stat(neighbor)).size > 0)
    assert.deepEqual(await fsp.readFile(src), original)
  })

  console.log(`\nSUMMARY: ${passed} passed, ${skipped} skipped, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

try {
  await main()
} finally {
  const rag = await import('../lib/rag.js').catch(() => null)
  if (rag && typeof rag.closeRagIndex === 'function') rag.closeRagIndex()
  await store.closeDb().catch(() => {})
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
}
