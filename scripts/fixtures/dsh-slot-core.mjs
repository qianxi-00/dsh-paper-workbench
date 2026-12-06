/*
 * Official DSH SlotCore test fixture; no runtime behavior has been rewritten.
 * Source: https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/client/ui-slots/src/index.ts
 * Original SHA-256: 88b9a30149c01827ee85dffc0050a723bf3dd7e8485856704804a681eb9c66d7
 * Node 24.20.0 stripTypeScriptTypes; remove facade re-exports, comments and blank lines.
 * The resulting JavaScript runs on Node 20/22 without a TypeScript dependency.
 * Runtime body SHA-256: 425b5416e73c7e41095421737de7f6f23524396dadc2db57fb52f363b627d7bc
 *
 * MIT License
 * 
 * Copyright (c) 2026 DeepSeek
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export function resolveSlotLabel(label                       )                     {
  return typeof label === 'function' ? label() : label
}
const NO_ENTRIES                         = Object.freeze([])
function hocCell(entry             )         {
  return JSON.stringify([entry.options.key, entry.options.id])
}
export class SlotCore {
          records = new Map                    ()
          factories = new Map                       ()
          mutateListeners = new Set                       ()
          handleScopes = new Map                                             ()
          dirty = new Set            ()
          flushScheduled = false
          abdicated = new WeakSet             ()
          entryErrorListeners
    = new Set                                                                                                                ()
  constructor() {
    const root = this.record('root')
    root.spec = { kind: 'single', scope: 'root' }
    root.declaredBy = '(built-in)'
    root.declarationEpoch = 1
  }
           registerFactory                  = ((rawOptions        , component         )               => {
    const options = rawOptions
    const record = this.factoryRecord(options.name)
    if (record.definition !== undefined) {
      throw new Error(`slot factory "${options.name}" already has a definition`)
    }
    for (const childKey of Object.keys(options.children ?? {})) {
      const childRecord = this.records.get(childKey)
      if (childRecord?.spec !== undefined) {
        throw new Error(`slot "${childKey}" is already declared (by ${childRecord.declaredBy ?? 'an unknown entry'})`)
      }
    }
    if (options.store !== undefined && typeof options.store !== 'function') {
      const pinned = this.handleScopes.get(options.store)
      if (pinned !== undefined && pinned.scope !== options.scope) {
        throw new Error(
          `store handle mounted under factory "${options.name}" (scope "${options.scope}") is already mounted under scope "${pinned.scope}" — one handle, one scope`)
      }
      if (pinned !== undefined) pinned.count += 1
      else this.handleScopes.set(options.store, { scope: options.scope, count: 1 })
    }
    const definition                = {
      name: options.name,
      component,
      scope: options.scope,
      ...(options.children === undefined ? {} : { children: options.children }),
      ...(options.store === undefined ? {} : { store: options.store }),
      ...(options.inject === undefined ? {} : { inject: options.inject }),
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.slots === undefined ? {} : { slots: options.slots }),
      ...(options.registrant === undefined ? {} : { registrant: options.registrant }),
    }
    record.definition = definition
    this.markFactoryDirty(record)
    const declarations                         = []
    for (const [childKey, childSpec] of Object.entries(options.children ?? {})) {
      const childRecord = this.record(childKey)
      childRecord.spec = childSpec
      childRecord.declaredBy = `factory "${options.name}"${options.registrant ? ` (${options.registrant})` : ''}`
      childRecord.parent = `factory:${options.name}`
      childRecord.declarationEpoch += 1
      declarations.push([childKey, childRecord])
    }
    for (const [childKey, childRecord] of declarations) this.markDirty(childKey, childRecord)
    for (const [, childRecord] of declarations) this.notifyDeclaration(childRecord)
    return () => {
      if (record.definition !== definition) return
      record.definition = undefined
      this.markFactoryDirty(record)
      if (definition.store !== undefined && typeof definition.store !== 'function') {
        const pinned = this.handleScopes.get(definition.store)
        if (pinned !== undefined && --pinned.count === 0) this.handleScopes.delete(definition.store)
      }
      this.releaseChildren(definition.children)
    }
  })
  factory(name        )                            {
    return this.factories.get(name)?.definition
  }
  factoryVersion(name        )         {
    return this.factories.get(name)?.version ?? 0
  }
  subscribeFactory(name        , listener            )             {
    const record = this.factoryRecord(name)
    record.listeners.add(listener)
    return () => { record.listeners.delete(listener) }
  }
  isFactoryLive(definition               )          {
    return this.factories.get(definition.name)?.definition === definition
  }
  register(options               , component         )             {
    const rec = this.records.get(options.name)
    if (!rec?.spec) {
      throw new Error(`slot "${options.name}" is not declared (a parent entry's children table must declare it)`)
    }
    const spec = rec.spec
    const priority = options.priority ?? 0
    const occupantHint = (occupant             ) =>
      `at priority ${priority}${occupant.registrant !== undefined ? ` (registered by ${occupant.registrant})` : ''} — register at a different priority to shadow it (lowest renders)`
    switch (spec.kind) {
      case 'single': {
        const occupant = rec.entries.find(e => (e.options.priority ?? 0) === priority)
        if (occupant) throw new Error(`single slot "${options.name}" already has a registration ${occupantHint(occupant)}`)
        break
      }
      case 'keyed': {
        if (options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`)
        const occupant = rec.entries.find(e => e.options.key === options.key && (e.options.priority ?? 0) === priority)
        if (occupant) {
          throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}" ${occupantHint(occupant)}`)
        }
        break
      }
      case 'list': {
        if (options.id === undefined) throw new Error(`list slot "${options.name}" requires options.id`)
        const occupant = rec.entries.find(e => e.options.id === options.id && (e.options.priority ?? 0) === priority)
        if (occupant) {
          throw new Error(`list slot "${options.name}" already has an entry with id "${options.id}" ${occupantHint(occupant)}`)
        }
        break
      }
      case 'hoc': {
        if (options.id === undefined) throw new Error(`hoc slot "${options.name}" requires options.id`)
        const occupant = rec.entries.find(e => e.options.id === options.id && e.options.key === options.key
          && (e.options.priority ?? 0) === priority)
        if (occupant) {
          const cell = options.key === undefined ? `id "${options.id}"` : `id "${options.id}" for key "${options.key}"`
          throw new Error(`hoc slot "${options.name}" already has an entry with ${cell} ${occupantHint(occupant)}`)
        }
        break
      }
      case 'chain':
        if (options.select === undefined) throw new Error(`chain slot "${options.name}" requires options.select`)
        break
    }
    if (options.children) {
      for (const childKey of Object.keys(options.children)) {
        const childRec = this.records.get(childKey)
        if (childRec?.spec) {
          throw new Error(`slot "${childKey}" is already declared (by ${childRec.declaredBy ?? 'an unknown entry'})`)
        }
      }
    }
    if (options.store !== undefined && typeof options.store !== 'function') {
      const pinned = this.handleScopes.get(options.store)
      if (pinned && pinned.scope !== spec.scope) {
        throw new Error(
          `store handle mounted under "${options.name}" (scope "${spec.scope}") is already mounted under scope "${pinned.scope}" — one handle, one scope`)
      }
      if (pinned) pinned.count += 1
      else this.handleScopes.set(options.store, { scope: spec.scope, count: 1 })
    }
    const entry              = {
      component,
      options: {
        ...(options.key !== undefined ? { key: options.key } : {}),
        ...(options.id !== undefined ? { id: options.id } : {}),
        ...(options.order !== undefined ? { order: options.order } : {}),
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
      },
      ...(options.select !== undefined ? { select: options.select } : {}),
      ...(options.inject !== undefined ? { inject: options.inject } : {}),
      ...(options.children !== undefined ? { children: options.children } : {}),
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
      ...(options.registrant !== undefined ? { registrant: options.registrant } : {}),
    }
    const next = [...rec.entries, entry]
    next.sort(spec.kind === 'list' || spec.kind === 'hoc'
      ? (a, b) => ((a.options.priority ?? 0) - (b.options.priority ?? 0)) || ((a.options.order ?? 0) - (b.options.order ?? 0))
      : (a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
    rec.entries = next
    this.markDirty(options.name, rec)
    if (options.children) {
      const declarations                                      = []
      for (const [childKey, childSpec] of Object.entries(options.children)) {
        const childRec = this.record(childKey)
        childRec.spec = childSpec
        childRec.declaredBy = `an entry in "${options.name}"${options.registrant ? ` (${options.registrant})` : ''}`
        childRec.parent = options.name
        childRec.declarationEpoch += 1
        declarations.push([childKey, childRec])
      }
      for (const [childKey, childRec] of declarations) {
        this.markDirty(childKey, childRec)
      }
      for (const [, childRec] of declarations) {
        this.notifyDeclaration(childRec)
      }
    }
    return () => {
      if (!rec.entries.includes(entry)) return
      rec.entries = rec.entries.filter(e => e !== entry)
      this.markDirty(options.name, rec)
      this.releaseEntry(entry)
    }
  }
  isLive(entry             )          {
    for (const rec of this.records.values()) {
      if (rec.entries.includes(entry)) return true
    }
    return false
  }
  entries(key        )                         {
    return this.records.get(key)?.entries ?? NO_ENTRIES
  }
  entriesOfSlot(key        )                         {
    const rec = this.records.get(key)
    if (!rec?.spec) return NO_ENTRIES
    const kind = rec.spec.kind
    if (kind === 'chain') return rec.entries
    const heads                = []
    const seenCells = new Set                    ()
    for (const entry of rec.entries) {
      if (this.abdicated.has(entry)) continue
      const cell = kind === 'keyed' ? entry.options.key
        : kind === 'list' ? entry.options.id
          : kind === 'hoc' ? hocCell(entry)
            : undefined
      if (seenCells.has(cell)) continue
      seenCells.add(cell)
      heads.push(entry)
    }
    return heads
  }
  spec                                  (key   )                                   {
    return this.records.get(key)?.spec
  }
  specDynamic(key        )                                     {
    return this.records.get(key)?.spec
  }
  snapshot(root         )                        {
    const buildSlot = (name        , seen             )                           => {
      const record = this.records.get(name)
      if (record?.spec === undefined || seen.has(name)) return undefined
      const branch = new Set(seen)
      branch.add(name)
      const active = new Set(this.entriesOfSlot(name))
      const children = [...this.records.entries()]
        .filter(([, candidate]) => candidate.spec !== undefined && candidate.parent === name)
        .flatMap(([child]) => {
          const node = buildSlot(child, branch)
          return node === undefined ? [] : [node]
        })
      return {
        type: 'slot',
        name,
        kind: record.spec.kind,
        scope: record.spec.scope,
        ...record.declaredBy === undefined ? {} : { declaredBy: record.declaredBy },
        occupants: record.entries.map(entry => ({
          ...entry.registrant === undefined ? {} : { registrant: entry.registrant },
          ...entry.options.key === undefined ? {} : { key: entry.options.key },
          ...entry.options.id === undefined ? {} : { id: entry.options.id },
          ...entry.options.order === undefined ? {} : { order: entry.options.order },
          priority: entry.options.priority ?? 0,
          active: active.has(entry),
        })),
        children,
      }
    }
    const buildFactory = (name        )                              => {
      const definition = this.factories.get(name)?.definition
      if (definition === undefined) return undefined
      const nodeName = `factory:${name}`
      const children = [...this.records.entries()]
        .filter(([, candidate]) => candidate.spec !== undefined && candidate.parent === nodeName)
        .flatMap(([child]) => {
          const node = buildSlot(child, new Set([nodeName]))
          return node === undefined ? [] : [node]
        })
      return {
        type: 'factory',
        name,
        scope: definition.scope,
        ...(definition.registrant === undefined ? {} : { registrant: definition.registrant }),
        children,
      }
    }
    if (root !== undefined) {
      const node = root.startsWith('factory:')
        ? buildFactory(root.slice('factory:'.length))
        : buildSlot(root, new Set())
      return node === undefined ? [] : [node]
    }
    const slots = [...this.records.entries()]
      .filter(([, record]) => record.spec !== undefined && record.parent === undefined)
      .flatMap(([name]) => {
        const node = buildSlot(name, new Set())
        return node === undefined ? [] : [node]
      })
    const factories = [...this.factories.keys()].flatMap((name) => {
      const node = buildFactory(name)
      return node === undefined ? [] : [node]
    })
    return [...slots, ...factories]
  }
  declarationEpoch(key        )         {
    return this.records.get(key)?.declarationEpoch ?? 0
  }
  subscribe(key        , fn            )             {
    const rec = this.record(key)
    rec.listeners.add(fn)
    return () => { rec.listeners.delete(fn) }
  }
  subscribeDeclaration(key        , fn            )             {
    const rec = this.record(key)
    rec.declarationListeners.add(fn)
    return () => { rec.declarationListeners.delete(fn) }
  }
  getVersion(key        )         {
    return this.records.get(key)?.version ?? 0
  }
  onMutate(fn                       )             {
    this.mutateListeners.add(fn)
    return () => { this.mutateListeners.delete(fn) }
  }
  reportEntryError(key        , entry             , error         , info                       )       {
    if (info.abdicate) {
      if (this.abdicated.has(entry)) return
      this.abdicated.add(entry)
      const rec = this.records.get(key)
      if (rec !== undefined) this.markDirty(key, rec)
    }
    for (const fn of [...this.entryErrorListeners]) fn(key, entry, error, { abdicated: info.abdicate })
  }
  reportFactoryError(name        , registration                             , error         )       {
    for (const fn of [...this.entryErrorListeners]) fn(`factory:${name}`, registration, error, { abdicated: false })
  }
  onEntryError(fn
           )             {
    this.entryErrorListeners.add(fn)
    return () => { this.entryErrorListeners.delete(fn) }
  }
          releaseEntry(entry             )       {
    if (entry.store !== undefined && typeof entry.store !== 'function') {
      const pinned = this.handleScopes.get(entry.store)
      if (pinned && --pinned.count === 0) this.handleScopes.delete(entry.store)
    }
    this.releaseChildren(entry.children)
  }
          releaseChildren(children                                                              )       {
    if (children === undefined) return
    for (const childKey of Object.keys(children)) {
      const childRec = this.records.get(childKey)
      if (!childRec) continue
      const doomed = childRec.entries
      childRec.spec = undefined
      childRec.declaredBy = undefined
      childRec.parent = undefined
      childRec.declarationEpoch += 1
      childRec.entries = NO_ENTRIES
      this.markDirty(childKey, childRec)
      this.notifyDeclaration(childRec)
      for (const dead of doomed) this.releaseEntry(dead)
    }
  }
          record(key        )             {
    let rec = this.records.get(key)
    if (!rec) {
      rec = {
        spec: undefined,
        declaredBy: undefined,
        parent: undefined,
        declarationEpoch: 0,
        entries: NO_ENTRIES,
        version: 0,
        listeners: new Set(),
        declarationListeners: new Set(),
      }
      this.records.set(key, rec)
    }
    return rec
  }
          factoryRecord(name        )                {
    let record = this.factories.get(name)
    if (record === undefined) {
      record = { definition: undefined, version: 0, listeners: new Set() }
      this.factories.set(name, record)
    }
    return record
  }
          markFactoryDirty(record               )       {
    record.version += 1
    queueMicrotask(() => {
      for (const listener of [...record.listeners]) listener()
    })
  }
          markDirty(key        , rec            )       {
    rec.version += 1
    for (const fn of [...this.mutateListeners]) fn(key)
    this.dirty.add(rec)
    if (!this.flushScheduled) {
      this.flushScheduled = true
      queueMicrotask(() => { this.flush() })
    }
  }
          notifyDeclaration(rec            )       {
    for (const fn of [...rec.declarationListeners]) fn()
  }
          flush()       {
    this.flushScheduled = false
    const dirty = [...this.dirty]
    this.dirty.clear()
    for (const rec of dirty) {
      for (const fn of [...rec.listeners]) fn()
    }
  }
}
