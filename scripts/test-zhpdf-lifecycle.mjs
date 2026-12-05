import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import test, { after } from 'node:test'

// Keep createApi, both schedulers, PDF publication and storage real. Only the
// document reader, PDF subprocess and model transport are controlled boundaries.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-zhpdf-lifecycle-'))
const source = path.join(root, 'source')
await fs.mkdir(source)
await fs.writeFile(path.join(source, 'package.json'), '{"type":"module"}')
await fs.cp(new URL('../lib/', import.meta.url), path.join(source, 'lib'), { recursive: true })
for (const [file, name, replacement] of [
  ['doc.js', 'getDoc', `export async function getDoc(id) {
    await globalThis.__zhLifecycleBoundary?.('doc', id)
    return {doc: JSON.parse(await fsp.readFile(store.paperFile(id, 'doc.json'), 'utf8'))}
  }`],
  ['pdf.js', 'callTool', `export async function callTool(command, payload) {
    if (command !== 'zhpdf') throw new Error('Unexpected external PDF command: ' + command)
    await globalThis.__zhLifecycleBoundary?.('render', payload.path)
    await fsp.copyFile(payload.path, payload.out)
    return {ok:true, pages:1, blocks:payload.pages.flatMap(page=>page.blocks).length, skipped:0}
  }`],
  ['ai.js', 'createAi', `export function createAi({store}) { return {
    async *translate(body, {signal}) {
      await globalThis.__zhLifecycleBoundary?.('translate', body.id, signal)
      if (signal.aborted) return
      const entries = {}
      for (const key of body.keys) {
        if (globalThis.__zhLifecycleOmit?.(body.id, key)) continue
        entries[key] = {zh:'合成译文。'}
        yield {event:'done', data:{key,text:entries[key].zh,model:'synthetic/model'}}
      }
      await store.mergeTrans(body.id, {entries})
      yield {event:'end',data:{ok:true,failed:0}}
    }
  } }`],
]) {
  const filePath = path.join(source, 'lib', file)
  const text = await fs.readFile(filePath, 'utf8')
  const expression = new RegExp('export (async )?function ' + name + '\\(')
  assert.equal([...text.matchAll(new RegExp(expression, 'g'))].length, 1)
  await fs.writeFile(filePath, text.replace(expression, (_, asyncKeyword = '') => asyncKeyword + 'function original_' + name + '(') + '\n' + replacement)
}
for (const file of ['index.js', 'zhpdf-jobs.js', 'zhpdf.js', 'translate-jobs.js', 'store.js']) {
  assert.deepEqual(await fs.readFile(path.join(source, 'lib', file)), await fs.readFile(new URL('../lib/' + file, import.meta.url)))
}
const load = name => import(pathToFileURL(path.join(source, 'lib', name + '.js')).href)
const store = await load('store')
const { createApi } = await load('index')
const api = createApi()
const otherApi = createApi()
await store.setConfig({ network: { mode: 'direct' } })
const original = Buffer.from('%PDF-1.4\nsynthetic lifecycle source; subprocess is a boundary double\n%%EOF\n')
const exists = file => fs.stat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function until(operation, label) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const value = await operation()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('fixture timeout: ' + label)
}
async function paper(id, translated = true) {
  await store.addPaper({ id, title: id, storage: 'copy', pageCount: 1 })
  await fs.writeFile(store.paperFile(id, 'paper.pdf'), original)
  await store.writeJsonAtomic(store.paperFile(id, 'doc.json'), {
    revision: 'synthetic-v1', sections: [],
    paragraphs: ['body1', 'body2'].map((hash, i) => ({id:hash, hash, kind:'body', text:'Ordinary synthetic paragraph '+i+'.', page:1, bbox:[40,80+i*40,300,100+i*40]})),
  })
  if (translated) await store.mergeTrans(id, {entries:{body1:{zh:'第一段。'},body2:{zh:'第二段。'}}})
}
async function terminal(id) {
  return until(async () => {
    const value = (await api['zhpdf.status']({id})).job
    return value && ['done', 'error', 'paused'].includes(value.status) && value
  }, 'terminal '+id)
}
async function removeWhenIdle(id) {
  return until(async () => {
    try { return await otherApi['library.remove']({id}) }
    catch (error) { if (!/中文版.*运行/.test(error.message)) throw error }
  }, 'idle remove '+id)
}
async function restoreAndCheck(id, removed) {
  assert.equal(await exists(store.paperDir(id)), false)
  assert.equal((await store.listPapers()).some(paper => paper.id === id), false)
  assert.deepEqual(await fs.readFile(path.join(removed.trashed, 'paper.pdf')), original)
  await api['zhpdf.status']({id})
  assert.equal(await exists(store.paperDir(id)), false, 'status must not recreate a removed paper')
  assert.equal((await api['trash.restore']({name:path.basename(removed.trashed)})).restored, true)
  assert.deepEqual(await fs.readFile(store.paperFile(id, 'paper.pdf')), original)
  assert.equal((await store.listPapers()).some(paper => paper.id === id), true)
}
after(async () => { await store.closeDb(); await fs.rm(root, { recursive: true, force: true }) })

// doc 2/3 and translate 2 exercise reinspection and the extra missing-key pass.
for (const [stage, occurrence] of [['doc',1],['doc',2],['doc',3],['translate',1],['translate',2],['render',1]]) {
  for (const fail of [false, true]) test(`API 移出拒绝 ${stage}/${occurrence} 等待中的任务，迟到${fail?'失败':'成功'}后可重试`, {timeout:10000}, async () => {
    const id = `${stage}-${occurrence}-${fail?'failure':'success'}`
    await paper(id, stage === 'render' || stage === 'doc' && occurrence === 1)
    const entered = deferred(), held = deferred()
    let count = 0, translatePass = 0
    globalThis.__zhLifecycleBoundary = async (kind, identity) => {
      if (kind === 'translate') translatePass++
      if (kind !== stage || ++count !== occurrence) return
      assert.ok(identity === id || identity === store.paperFile(id, 'paper.pdf'))
      entered.resolve()
      await held.promise
      if (fail) throw new Error('synthetic late failure')
    }
    globalThis.__zhLifecycleOmit = (_id, key) => (occurrence === 3 || stage === 'translate' && occurrence === 2) && translatePass === 1 && key === 'body2'
    let removalError, removed
    try {
      await api['zhpdf.prepare']({id})
      await entered.promise
      try { removed = await otherApi['library.remove']({id}) } catch (error) { removalError = error }
    } finally { held.resolve() }
    const state = await terminal(id)
    // In the old implementation the removal succeeds and catch/save recreates
    // papers/<id>/zhpdf.job.json. Keep this assertion about the exact symptom.
    if (removed) assert.equal(await exists(store.paperDir(id)), false, 'late task recreated the successfully removed paper directory')
    assert.match(removalError?.message || '', /中文版.*运行/, 'busy API removal must be explicitly rejected')
    assert.deepEqual(await fs.readFile(store.paperFile(id, 'paper.pdf')), original)
    assert.equal(state.status, fail ? 'error' : 'done', JSON.stringify(state))
    globalThis.__zhLifecycleBoundary = undefined
    globalThis.__zhLifecycleOmit = undefined
    // A successful guarded removal proves the run's final write has settled.
    // Reading the destination while atomic rename is pending can itself cause
    // EPERM on Windows; inspect the relocated record only after this barrier.
    const removedAfterSettled = await removeWhenIdle(id)
    assert.equal(JSON.parse(await fs.readFile(path.join(removedAfterSettled.trashed,'zhpdf.job.json'),'utf8')).status, state.status)
    await restoreAndCheck(id, removedAfterSettled)
  })
}

test('移出后 prepare/resume 拒绝缺失论文，恢复后能重新生成', async () => {
  const id = 'missing-lifecycle'
  await paper(id)
  const removed = await api['library.remove']({id})
  await assert.rejects(api['zhpdf.prepare']({id}), /论文不存在/)
  await assert.rejects(api['zhpdf.resume']({id}), /论文不存在/)
  assert.equal(await exists(store.paperDir(id)), false)
  await restoreAndCheck(id, removed)
  await api['zhpdf.prepare']({id})
  assert.equal((await terminal(id)).status, 'done')
  await removeWhenIdle(id)
})

test('真实目标冲突及历史孤立任务残留保留双方字节', async () => {
  for (const file of ['paper.pdf','zhpdf.job.json']) {
    const id = file === 'paper.pdf' ? 'real-conflict' : 'historical-orphan'
    await paper(id)
    const removed = await api['library.remove']({id})
    const foreign = Buffer.from('preserve target '+file)
    await fs.mkdir(store.paperDir(id))
    await fs.writeFile(store.paperFile(id,file), foreign)
    await assert.rejects(api['trash.restore']({name:path.basename(removed.trashed)}), /已存在/)
    assert.deepEqual(await fs.readFile(store.paperFile(id,file)), foreign)
    assert.deepEqual(await fs.readFile(path.join(removed.trashed,'paper.pdf')), original)
  }
})

test('普通移出及新进程 API 恢复保留源字节和索引', async () => {
  const id = 'restart-restore'
  await paper(id)
  const removed = await api['library.remove']({id})
  const child = spawnSync(process.execPath, ['--input-type=module','-e', `
    import assert from 'node:assert/strict';
    const store = await import(${JSON.stringify(pathToFileURL(path.join(source,'lib/store.js')).href)});
    const {createApi} = await import(${JSON.stringify(pathToFileURL(path.join(source,'lib/index.js')).href)});
    assert.equal((await createApi()['trash.restore']({name:${JSON.stringify(path.basename(removed.trashed))}})).restored,true);
    assert.equal((await store.listPapers()).some(p=>p.id==='restart-restore'),true);
    await store.closeDb();
  `], {env:process.env,encoding:'utf8',windowsHide:true,timeout:15000})
  assert.equal(child.status,0,child.stderr)
  assert.deepEqual(await fs.readFile(store.paperFile(id,'paper.pdf')),original)
})

for (const method of ['zhpdf.inspect','zhpdf.build']) test(`${method} 的生产入口也阻止等待期间移出`, async () => {
  const id = method.replace('.','-')
  await paper(id)
  const entered = deferred(), held = deferred()
  globalThis.__zhLifecycleBoundary = async kind => { if (kind === 'doc') { entered.resolve(); await held.promise } }
  const operation = api[method]({id})
  try {
    await entered.promise
    await assert.rejects(otherApi['library.remove']({id}), /中文版.*运行/)
  } finally { held.resolve() }
  await operation
  globalThis.__zhLifecycleBoundary = undefined
  await restoreAndCheck(id, await removeWhenIdle(id))
})

test('移出与 prepare 同时到达时不能启动已移出的论文', async () => {
  const id = 'remove-prepare-race'
  await paper(id)
  const outcomes = await Promise.allSettled([api['library.remove']({id}),otherApi['zhpdf.prepare']({id})])
  assert.equal(outcomes[0].status,'fulfilled')
  assert.equal(outcomes[1].status,'rejected')
  assert.match(outcomes[1].reason.message,/论文不存在/)
  assert.equal(await exists(store.paperDir(id)),false)
  await restoreAndCheck(id,outcomes[0].value)
})

test('暂停任务移出恢复后继续，已变更源仍被身份门禁拒绝', async () => {
  const id = 'paused-restore'
  await paper(id,false)
  const entered = deferred()
  globalThis.__zhLifecycleBoundary = async (kind,_id,signal) => {
    if(kind !== 'translate') return
    entered.resolve()
    if (!signal.aborted) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  }
  const first = (await api['zhpdf.prepare']({id})).job
  await entered.promise
  assert.equal((await api['zhpdf.pause']({id})).job.status,'paused')
  globalThis.__zhLifecycleBoundary=undefined
  await restoreAndCheck(id,await removeWhenIdle(id))
  assert.equal((await api['zhpdf.status']({id})).job.id,first.id)
  await fs.writeFile(store.paperFile(id,'paper.pdf'),'different source')
  await assert.rejects(api['zhpdf.resume']({id}),/源 PDF|文档.*变化/)
  await fs.writeFile(store.paperFile(id,'paper.pdf'),original)
  assert.equal((await api['zhpdf.resume']({id})).job.id,first.id)
  assert.equal((await terminal(id)).status,'done')
  await removeWhenIdle(id)
})

test('独立冷启动接续 running，paused 等待继续，恢复时仍拒绝忙任务移出', async () => {
  for (const status of ['running','paused']) {
    const id = 'cold-'+status
    await paper(id)
    await store.writeJsonAtomic(store.paperFile(id,'zhpdf.job.json'),{
      version:1,id:'zj-'+id,paperId:id,purpose:'zhpdf',status,phase:'checking',createdAt:new Date().toISOString(),error:'',
    })
    const child = spawnSync(process.execPath,['--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import {promises as fs} from 'node:fs';
      const store=await import(${JSON.stringify(pathToFileURL(path.join(source,'lib/store.js')).href)});
      const {createApi}=await import(${JSON.stringify(pathToFileURL(path.join(source,'lib/index.js')).href)});
      const api=createApi(), id=${JSON.stringify(id)};
      let release,entered;
      const held=new Promise(r=>release=r), started=new Promise(r=>entered=r);
      globalThis.__zhLifecycleBoundary=async kind=>{if(kind==='doc'){entered();await held}};
      const initial=(await api['zhpdf.status']({id})).job;
      assert.equal(initial.status,${JSON.stringify(status)});
      const resuming=initial.status==='paused' ? api['zhpdf.resume']({id}) : null;
      await started;
      await assert.rejects(api['library.remove']({id}),/中文版.*运行/);
      release();
      await resuming;
      const deadline=Date.now()+5000;
      while(true){
        const saved=(await api['zhpdf.status']({id})).job;
        if(saved.status==='error') throw new Error(saved.error);
        if(saved.status==='done') {
          try {await api['zhpdf.inspect']({id});break}
          catch(error){if(!/中文版.*运行/.test(error.message))throw error}
        }
        if(Date.now()>deadline) throw new Error('cold recovery timeout');
        await new Promise(r=>setTimeout(r,5));
      }
      assert.equal((await api['zhpdf.status']({id})).stale,false);
      await store.closeDb();
    `],{env:process.env,encoding:'utf8',windowsHide:true,timeout:15000})
    assert.equal(child.status,0,child.stderr+'\n'+child.stdout)
    assert.equal(JSON.parse(await fs.readFile(store.paperFile(id,'zhpdf.job.json'),'utf8')).status,'done')
  }
})

test('同 id 新入库不能继承已移出论文的暂停任务代次', async () => {
  const id='new-paper-generation'
  await paper(id)
  await store.writeJsonAtomic(store.paperFile(id,'zhpdf.job.json'),{
    version:1,id:'zj-old-generation',paperId:id,purpose:'zhpdf',status:'paused',phase:'checking',createdAt:new Date().toISOString(),error:'',
  })
  assert.equal((await api['zhpdf.status']({id})).job.id,'zj-old-generation')
  const old=await api['library.remove']({id})
  await paper(id)
  const next=(await api['zhpdf.prepare']({id})).job
  assert.notEqual(next.id,'zj-old-generation')
  assert.equal((await terminal(id)).status,'done')
  await removeWhenIdle(id)
  assert.equal(JSON.parse(await fs.readFile(path.join(old.trashed,'zhpdf.job.json'),'utf8')).id,'zj-old-generation')
  assert.deepEqual(await fs.readFile(path.join(old.trashed,'paper.pdf')),original)
})

test('移出之前发起的迟到状态读取不能重新缓存旧任务代次', async () => {
  const id='late-status-generation'
  await paper(id)
  await store.writeJsonAtomic(store.paperFile(id,'zhpdf.job.json'),{
    version:1,id:'zj-old-status',paperId:id,purpose:'zhpdf',status:'paused',phase:'checking',createdAt:new Date().toISOString(),error:'',
  })
  const readFile=fs.readFile, entered=deferred(), held=deferred()
  let intercepted=false
  fs.readFile=async function(file,...args) {
    const value=await readFile.call(this,file,...args)
    if (!intercepted && file===store.paperFile(id,'zhpdf.job.json')) {
      intercepted=true;entered.resolve();await held.promise
    }
    return value
  }
  let late,removed
  try {
    late=api['zhpdf.status']({id})
    await entered.promise
    await assert.rejects(otherApi['library.remove']({id}),/中文版.*运行/)
  } finally {held.resolve();fs.readFile=readFile}
  assert.equal((await late).job.id,'zj-old-status')
  removed=await removeWhenIdle(id)
  assert.equal((await api['zhpdf.status']({id})).job,null)
  await paper(id)
  assert.notEqual((await api['zhpdf.prepare']({id})).job.id,'zj-old-status')
  assert.equal((await terminal(id)).status,'done')
  await removeWhenIdle(id)
  assert.equal(JSON.parse(await fs.readFile(path.join(removed.trashed,'zhpdf.job.json'),'utf8')).id,'zj-old-status')
})
