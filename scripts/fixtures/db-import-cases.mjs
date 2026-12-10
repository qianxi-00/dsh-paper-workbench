// Shapes that must be rejected before importing any paper in the batch.
export const invalidPaperShapes = [
  ['paper', null], ['paper', []], ['paper', 'text'], ['paper', 42], ['paper', false],
  ['translations', { translations: null }], ['translations', { translations: [] }],
  ['translations', { translations: 'text' }], ['translations', { translations: false }],
  ['translations.entries', { translations: { entries: null } }],
  ['translations.entries', { translations: { entries: [] } }],
  ['translations.entries', { translations: { entries: 'text' } }],
  ['translations.entries', { translations: { entries: 42 } }],
  ['annotations', { annotations: null }], ['annotations', { annotations: {} }],
  ['annotations', { annotations: 'text' }], ['annotations', { annotations: false }],
  ['studyNotes', { studyNotes: null }], ['studyNotes', { studyNotes: {} }],
  ['studyNotes', { studyNotes: 'text' }], ['studyNotes', { studyNotes: 42 }],
  ['review', { review: [] }], ['review', { review: 'text' }],
  ['review', { review: false }], ['review', { review: 42 }],
]

export function paperPayload(label) {
  return {
    translations: { target: 'zh', model: 'synthetic', entries: { original: label } },
    annotations: [{ id: 'ann', paragraphKey: 'original', quote: label, note: 'annotation', page: 1 }],
    studyNotes: [{ id: 'note', title: 'Study', markdown: 'Note ' + label }],
    review: { at: '2026-12-10T00:00:00.000Z', mode: 'static', issues: [], stats: { paragraphs: 1 } },
  }
}
