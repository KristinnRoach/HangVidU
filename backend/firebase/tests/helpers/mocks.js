const assert = require('node:assert/strict');

function createMockDb(initialState = {}) {
  const store = structuredClone(initialState);

  function getAt(path) {
    if (!path) return store;
    const parts = path.split('/').filter(Boolean);
    let current = store;
    for (const part of parts) {
      if (current == null || typeof current !== 'object') {
        return null;
      }
      current = current[part];
    }
    return current === undefined ? null : current;
  }

  function setAt(path, value) {
    const parts = path.split('/').filter(Boolean);
    const leaf = parts.pop();
    let current = store;
    for (const part of parts) {
      if (current[part] == null || typeof current[part] !== 'object') {
        if (value === null) return;
        current[part] = {};
      }
      current = current[part];
    }
    if (value === null) {
      delete current[leaf];
    } else {
      current[leaf] = value;
    }
  }

  return {
    store,
    ref(path = '') {
      return {
        async once(event) {
          assert.equal(event, 'value');
          return { val: () => getAt(path) };
        },
        async update(updates) {
          for (const [key, value] of Object.entries(updates)) {
            const fullPath = path ? `${path}/${key}` : key;
            setAt(fullPath, value);
          }
        },
        async transaction(updateFn) {
          // Simulate Firebase Admin RTDB's cold-cache first pass: updateFn(null)
          // runs locally before syncing with the server, and returning undefined
          // aborts immediately without reading the stored node.
          const firstPass = updateFn(null);
          if (firstPass === undefined) {
            return { committed: false, snapshot: { val: () => getAt(path) } };
          }
          const current = getAt(path);
          if (current == null) {
            setAt(path, firstPass);
            return { committed: true, snapshot: { val: () => getAt(path) } };
          }
          const retryPass = updateFn(structuredClone(current));
          if (retryPass === undefined) {
            return { committed: false, snapshot: { val: () => getAt(path) } };
          }
          setAt(path, retryPass);
          return { committed: true, snapshot: { val: () => getAt(path) } };
        },
      };
    },
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

module.exports = { createMockDb, createMockRes };
