import { test } from 'node:test'
import assert from 'node:assert/strict'

// The reader runs directly from scripts/ while this spec runs from lib-test/.
const { clientRegistration, esmNames } = await import(
  new URL('../../scripts/host-client-surface.mjs', import.meta.url).href
)

test('a static client exposes only the public side of an ESM alias', () => {
  assert.deepEqual(
    esmNames('const internal = 1; export { internal as hook };'),
    new Set(['hook']),
  )
})

test('loader presence, a chunk or a private declaration cannot supply a missing public export', () => {
  const source = `
    window.__ModuleLoader__.load({id:'ui', chunk:'private.js', factory:require=>{exports.Icon=1;return module.exports}});
    window.__ModuleLoader__.load({id:'ui', factory:require=>{
      var module={exports:{}}; var exports=module.exports;
      function Icon(){} function nested(){exports.Icon=Icon}
      exports.hook=Icon; exports.Icon=Icon;
      return module.exports
    }, provides:{'react':require=>require('./react.js')}});
  `
  const row = clientRegistration(source, 'ui')
  assert.deepEqual(row.modules, new Set(['ui', 'react']))
  assert.deepEqual(row.names, new Set(['hook', 'Icon']))
  const missing = clientRegistration(
    source.replace('exports.Icon=Icon;', ''),
    'ui',
  )
  assert.deepEqual(missing.names, new Set(['hook']))
  assert.throws(
    () => clientRegistration(source, 'absent'),
    /main client registration/,
  )
})
