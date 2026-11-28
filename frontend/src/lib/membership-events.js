// Lightweight membership-block event bridge between api.js and useStore.js so
// unit tests mocking api.js without extra exports never fail on missing symbols.
let handler = null

export function setMembershipBlockHandler(fn) {
  handler = typeof fn === 'function' ? fn : null
}

export function emitMembershipBlocked(code) {
  handler?.(code)
}
