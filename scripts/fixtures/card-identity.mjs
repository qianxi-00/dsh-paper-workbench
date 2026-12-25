import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readColdLibrary } from './cold-library.mjs'
import { createTools } from '../../lib/tools.js'
import { listCards, locateCard, upsertCard } from '../../lib/obsidian.js'

const backup = file => file.replace(/\.md$/, '.pb-backup.md')

export async function checkCardIdentity(check, store, api, kb) {
  const tool = createTools(api).find(item => item.name === 'paper_obsidian')
  const write = async (id, report) => {
    const result = await tool.execute({ action: 'upsert', id, report })
    assert.ok(!result.isError, result.text)
    const card = JSON.parse(result.text)
    assert.deepEqual(card.skipped, [])
    return card
  }
  for (const mode of ['same-title', 'normalized', 'same-folder']) {
    await check('paper_obsidian keeps reports, source and links separate: ' + mode, async () => {
      const title = 'Study ' + mode
      const before = (await listCards(kb)).length
      const papers = [
        { title, topics: ['Alpha'], status: 'reading' },
        { title: mode === 'same-title' ? title : title + '?', topics: [mode === 'same-folder' ? 'Alpha' : 'Beta'] },
        { title: title + ' (2)', topics: ['Alpha'] },
      ]
      for (const [i, paper] of papers.entries()) {
        paper.id = mode + '-' + i
        paper.doi = '10.0000/' + paper.id
        paper.srcPath = path.join(store.DATA_ROOT, paper.id + '.pdf')
        await fs.writeFile(paper.srcPath, '%PDF-1.4\n% ' + paper.id + '\n%%EOF\n')
        assert.equal((await store.addPaper(paper)).existed, false)
      }
      const [a, b, neighbor] = papers
      const n = await write(neighbor.id, 'Neighbor report')
      const neighborBytes = await fs.readFile(n.path)
      const first = await write(a.id, 'Report A')
      const raw = (await fs.readFile(first.path, 'utf8')).replace('---\n', '---\n# keep\ncustom: [one, two]\n')
      const userCopy = '\uFEFF' + (raw + '\n## 人工记录\n\nUSER A\n').replace(/\n/g, '\r\n')
      await fs.writeFile(first.path, userCopy)
      assert.equal((await write(a.id, 'Report A')).changed, false)
      if (mode === 'same-folder') {
        // An association left over from the old collision must not override an explicit PDF source.
        await store.updateMeta(b.id, { vaultCard: first.path })
      }
      const beforeB = await api['vault.read']({ id: b.id }).catch(error => {
        assert.match(error.message, /没有找到/)
        return null
      })
      await api['library.update']({ id: b.id, patch: { priority: 'low' } })
      const second = await write(b.id, 'Report B')
      assert.notEqual(first.path, second.path, 'distinct PDF sources must own distinct cards')
      assert.equal(beforeB, null, 'an unlinked source must not return a different paper by title or stale association')
      assert.equal(second.created, true)
      assert.notEqual(n.path, second.path)
      const originalB = await fs.readFile(second.path)
      await api['library.update']({ id: b.id, patch: { status: 'read', priority: 'high' } })
      assert.deepEqual(await fs.readFile(backup(second.path)), originalB)
      const updatedB = await fs.readFile(second.path)
      assert.equal((await write(b.id, 'Report B revised')).path, second.path)
      assert.deepEqual(await fs.readFile(backup(second.path)), updatedB)
      assert.equal((await write(b.id, 'Report B revised')).changed, false)
      assert.equal(await fs.readFile(first.path, 'utf8'), userCopy)
      assert.deepEqual(await fs.readFile(n.path), neighborBytes)
      assert.equal((await listCards(kb)).length, before + 3)
      const cold = readColdLibrary(store, papers)
      for (const [i, card] of [first, second, n].entries()) {
        const paper = papers[i]
        const meta = await store.getMeta(paper.id)
        assert.equal(meta.vaultCard, card.path)
        assert.equal(meta.doi, paper.doi)
        const read = await api['vault.read']({ id: paper.id })
        assert.deepEqual(cold[i], { meta, card: read })
        assert.equal(read.path, card.path)
        assert.equal(read.frontmatter.source, paper.srcPath)
        assert.notEqual(read.frontmatter.source_relative, first.path)
        assert.equal(read.frontmatter.paper_category, paper.topics[0])
        assert.equal(read.frontmatter.paper_status, ['reading', 'read', 'unread'][i])
        assert.equal(read.frontmatter.paper_priority, ['normal', 'high', 'normal'][i])
        assert.ok(read.body.includes(['Report A', 'Report B revised', 'Neighbor report'][i]))
        assert.equal(await fs.readFile(paper.srcPath, 'utf8'), '%PDF-1.4\n% ' + paper.id + '\n%%EOF\n')
      }
      assert.equal((await locateCard(kb, { source: b.srcPath, title: 'Renamed' })).path, second.path)
    })
  }
  await check('concurrent same-folder creation rechecks source under the file lock', async () => {
    const papers = ['a.pdf', 'b.pdf', 'c.pdf'].map(source => ({ title: 'Concurrent sources', source, fields: { source } }))
    const results = await Promise.all(papers.map(paper => upsertCard(kb, paper)))
    assert.equal(new Set(results.map(result => result.path)).size, papers.length)
    for (const [i, paper] of papers.entries()) {
      assert.equal((await locateCard(kb, paper)).path, results[i].path)
      assert.equal((await upsertCard(kb, paper)).changed, false)
    }
  })
  await check('copied PDF reuses the original vault card after a title change', async () => {
    const srcPath = path.join(store.DATA_ROOT, 'original.pdf')
    await fs.writeFile(srcPath, '%PDF-1.4\n% copy\n%%EOF\n')
    const card = await upsertCard(kb, { title: 'Original title', source: srcPath })
    const { meta } = await store.addPaper({
      id: 'copied-card', title: 'Changed title', storage: 'copy', srcPath, vaultCard: card.path,
    }, { copyFrom: srcPath })
    assert.notEqual(meta.srcPath, srcPath)
    assert.equal((await api['vault.read']({ id: meta.id })).path, card.path)
    assert.equal((await write(meta.id, 'Copied report')).path, card.path)
    assert.equal((await api['vault.read']({ id: meta.id })).frontmatter.source, meta.srcPath)
  })
  await check('legacy source-free card gains a source and numbered user files remain untouched', async () => {
    const title = 'Existing note'
    const first = await upsertCard(kb, { title })
    const manual = path.join(path.dirname(first.path), 'Existing note (2).md')
    await fs.writeFile(manual, 'User note')
    assert.equal((await upsertCard(kb, { title, source: 'original.pdf' })).path, first.path)
    const second = await upsertCard(kb, { title, source: 'separate.pdf' })
    assert.equal(second.created, true)
    assert.equal((await locateCard(kb, { source: 'original.pdf' })).path, first.path)
    assert.equal(await fs.readFile(manual, 'utf8'), 'User note')
  })
}
