import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { loadPlugin } from '@kettuai/plugin-api/testing'

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

function createHarness(fetchHandler, overrides = {}) {
  return loadPlugin(PLUGIN_DIR, {
    settings: {
      endpoint: 'https://hs.example.test/server',
      bankStrategy: 'single_bank_tagged',
      bankId: 'default',
      bankIdTemplate: 'kettu-{layer}-{scope}',
      recallBudget: 'mid',
      recallTypes: 'all',
      contextLimit: '20',
      recallMinScore: '0.2',
      ...(overrides.settings || {}),
    },
    secrets: {
      apiKey: 'secret-token-1234',
      ...(overrides.secrets || {}),
    },
    locale: overrides.locale || 'en',
    fetch: fetchHandler,
  })
}

test('memory.getStatus probes bank stats and reports healthy counts', async () => {
  const plugin = createHarness((req) => {
    assert.equal(req.url, 'https://hs.example.test/server/v1/default/banks/default/stats')
    return {
      status: 200,
      body: {
        bank_id: 'default',
        total_nodes: 42,
        total_links: 88,
        total_documents: 9,
        total_observations: 12,
      },
    }
  })

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(status.healthy, true)
  assert.equal(status.counts.global, 42)
  assert.match(status.summary, /42 nodes/)
  assert.equal(
    plugin.requests[0].headers.authorization ?? plugin.requests[0].headers.Authorization,
    'Bearer secret-token-1234',
  )
})

test('memory.getStatus requires API key for Hindsight Cloud', async () => {
  const plugin = createHarness(
    () => ({ status: 200, body: {} }),
    {
      settings: { endpoint: 'https://api.hindsight.ai' },
      secrets: { apiKey: null },
    },
  )

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(status.healthy, false)
  assert.match(status.summary, /needs_setup/)
})

test('memory.getStatus maps 401 to auth_failed and redacts secret', async () => {
  const plugin = createHarness(() => ({
    status: 401,
    body: { detail: 'Bad bearer secret-token-1234' },
  }))

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(status.healthy, false)
  assert.match(status.summary, /^auth_failed:/)
  assert.doesNotMatch(status.summary, /secret-token-1234/)
})

test('memory.getSessionContext enforces maxBytes and global scope isolation', async () => {
  const plugin = createHarness((req) => {
    assert.match(req.url, /\/v1\/default\/banks\/default\/memories\/list\?/)
    return {
      status: 200,
      body: {
        items: [
          {
            id: 'mem-global-1',
            text: 'User prefers mise for runtimes.',
            fact_type: 'observation',
            tags: [],
            date: '2026-12-20T10:00:00Z',
          },
          {
            id: 'mem-proj-1',
            text: 'Project-only fact that must not leak into global.',
            fact_type: 'world',
            tags: ['project:my-repo'],
            date: '2026-12-21T10:00:00Z',
          },
          {
            id: 'mem-global-2',
            text: 'Use uv for Python virtual environments.',
            fact_type: 'world',
            tags: ['kettu:global'],
            date: '2026-12-22T10:00:00Z',
          },
        ],
        total: 3,
      },
    }
  })

  const ctx = await plugin.hook('memory.getSessionContext', {
    scope: { layer: 'global' },
    maxBytes: 2000,
  })
  assert.equal(ctx.kind, 'entries')
  assert.deepEqual(
    ctx.entries.map((e) => e.id),
    ['mem-global-1', 'mem-global-2'],
  )
})

test('memory.list uses semantic recall with minScore filtering and project tag interoperability', async () => {
  const plugin = createHarness((req) => {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, 'https://hs.example.test/server/v1/default/banks/default/memories/recall')
    assert.deepEqual(req.body.tags, ['project:repo-key-1', 'project:Hindsight-Kettu'])
    assert.equal(req.body.tags_match, 'any_strict')
    return {
      status: 200,
      body: {
        results: [
          {
            id: 'obs-high',
            text: 'Plugin uses network.custom and tools permissions.',
            type: 'observation',
            tags: ['project:repo-key-1'],
            scores: { final: 0.78 },
          },
          {
            id: 'ext-agent-fact',
            text: 'External Claude Code fact tagged by project name.',
            type: 'world',
            tags: ['project:Hindsight-Kettu'],
            scores: { final: 0.65 },
          },
          {
            id: 'obs-low',
            text: 'Low relevance noise hit.',
            type: 'world',
            tags: ['project:repo-key-1'],
            scores: { final: 0.05 },
          },
        ],
      },
    }
  })

  const res = await plugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'repo-key-1', projectName: 'Hindsight Kettu' },
    query: 'permissions',
    offset: 0,
    limit: 10,
  })
  assert.equal(res.mode, 'semantic')
  assert.equal(res.items.length, 2)
  assert.equal(res.items[0].id, 'obs-high')
  assert.equal(res.items[0].readOnly, true)
  assert.equal(res.items[1].id, 'ext-agent-fact')
})

test('per_scope_bank strategy routes project scope to derived bank ID', async () => {
  const plugin = createHarness(
    (req) => {
      assert.equal(
        req.url,
        'https://hs.example.test/server/v1/default/banks/kettu-project-my-app/memories/list?limit=10&offset=0',
      )
      return { status: 200, body: { items: [], total: 0 } }
    },
    { settings: { bankStrategy: 'per_scope_bank' } },
  )

  const res = await plugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'my/app', projectName: 'My App' },
    offset: 0,
    limit: 10,
  })
  assert.equal(res.mode, 'keyword')
  assert.equal(res.items.length, 0)
})

test('memory.create retains untagged global item and resolves extracted unit ID', async () => {
  let step = 0
  const plugin = createHarness((req) => {
    step++
    if (step === 1) {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, 'https://hs.example.test/server/v1/default/banks/default/memories')
      assert.equal(req.body.items[0].tags, undefined)
      assert.equal(req.body.items[0].metadata.kettu_title, 'Deploy rule')
      return { status: 200, body: { success: true, bank_id: 'default', items_count: 1, async: false } }
    }
    assert.equal(req.method, 'GET')
    assert.match(req.url, /\/memories\/list\?document_id=kettu-global-/)
    return {
      status: 200,
      body: {
        items: [
          {
            id: 'unit-uuid-1',
            text: 'Deploy rule — Always run tests\n\nRun node --test before reload.',
            fact_type: 'world',
            tags: [],
            metadata: {
              kettu_layer: 'global',
              kettu_title: 'Deploy rule',
              kettu_description: 'Always run tests',
            },
          },
        ],
        total: 1,
      },
    }
  })

  const created = await plugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: {
      title: 'Deploy rule',
      description: 'Always run tests',
      body: 'Run node --test before reload.',
    },
    source: { agentId: 'antigravity', sessionId: 'sess-1' },
  })
  assert.equal(created.ok, true)
  assert.equal(created.entry.id, 'unit-uuid-1')
  assert.equal(created.entry.title, 'Deploy rule')
  assert.equal(created.entry.body, 'Run node --test before reload.')
})

test('project and bot layers write interoperable name tags and custom botTagMap aliases', async () => {
  const seenCreates = []
  const plugin = createHarness(
    (req) => {
      if (req.method === 'POST' && req.url.endsWith('/memories')) {
        seenCreates.push(req.body.items[0])
        return { status: 200, body: { success: true, bank_id: 'default', items_count: 1, async: false } }
      }
      if (req.method === 'POST' && req.url.endsWith('/memories/recall')) {
        assert.deepEqual(req.body.tags, ['bot:bot-e24f', 'bot:小助理', 'hermes', 'grok:assistant'])
        assert.equal(req.body.tags_match, 'any_strict')
        return {
          status: 200,
          body: {
            results: [
              {
                id: 'hermes-mem-1',
                text: 'Memory written by Hermes bot.',
                type: 'world',
                tags: ['hermes'],
                scores: { final: 0.9 },
              },
            ],
          },
        }
      }
      if (req.method === 'GET' && req.url.includes('/memories/list') && !req.url.includes('document_id=')) {
        return {
          status: 200,
          body: {
            items: [
              { id: 'global-1', text: 'Untagged global', fact_type: 'world', tags: [] },
              { id: 'hermes-only', text: 'Hermes private', fact_type: 'world', tags: ['hermes'] },
            ],
            total: 2,
          },
        }
      }
      return { status: 200, body: { items: [], total: 0 } }
    },
    { settings: { botTagMap: '小助理=hermes|grok:assistant' } },
  )

  await plugin.hook('memory.create', {
    scope: { layer: 'project', projectKey: 'proj-hash-1', projectName: 'hindsight-kettu' },
    draft: { title: 'Proj note', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  await plugin.hook('memory.create', {
    scope: { layer: 'bot', botId: 'bot-e24f', botName: '小助理' },
    draft: { title: 'Bot note', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })

  assert.deepEqual(seenCreates[0].tags, ['project:proj-hash-1', 'project:hindsight-kettu'])
  assert.deepEqual(seenCreates[1].tags, ['bot:bot-e24f', 'bot:小助理', 'hermes', 'grok:assistant'])

  const botRecall = await plugin.hook('memory.list', {
    scope: { layer: 'bot', botId: 'bot-e24f', botName: '小助理' },
    query: 'hermes',
    offset: 0,
    limit: 10,
  })
  assert.deepEqual(
    botRecall.items.map((e) => e.id),
    ['hermes-mem-1'],
  )

  // Mapped custom bot tags must not leak into global scope.
  const globalCtx = await plugin.hook('memory.getSessionContext', {
    scope: { layer: 'global' },
    maxBytes: 2000,
  })
  assert.deepEqual(
    globalCtx.entries.map((e) => e.id),
    ['global-1'],
  )
})

test('memory.get marks observation as readOnly and memory.update maps read_only error', async () => {
  const plugin = createHarness((req) => {
    if (req.method === 'GET') {
      return {
        status: 200,
        body: {
          id: 'obs-1',
          text: 'Consolidated insight.',
          fact_type: 'observation',
          tags: ['kettu:global'],
        },
      }
    }
    return {
      status: 400,
      body: { detail: 'Only world/experience facts can be curated; observations are derived.' },
    }
  })

  const entry = await plugin.hook('memory.get', { scope: { layer: 'global' }, id: 'obs-1' })
  assert.equal(entry.readOnly, true)

  const updated = await plugin.hook('memory.update', {
    scope: { layer: 'global' },
    id: 'obs-1',
    draft: { title: 'Edit', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(updated.ok, false)
  assert.equal(updated.code, 'read_only')
})

test('memory.delete soft-invalidates memory unit via PATCH', async () => {
  const plugin = createHarness((req) => {
    assert.equal(req.method, 'PATCH')
    assert.equal(req.url, 'https://hs.example.test/server/v1/default/banks/default/memories/unit-1')
    assert.equal(req.body.state, 'invalidated')
    return { status: 200, body: { id: 'unit-1', state: 'invalidated' } }
  })

  const res = await plugin.hook('memory.delete', { scope: { layer: 'global' }, id: 'unit-1' })
  assert.deepEqual(res, { ok: true, deleted: true })
})

test('reflect agent tool calls Hindsight /reflect endpoint', async () => {
  const plugin = createHarness((req) => {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, 'https://hs.example.test/server/v1/default/banks/default/reflect')
    assert.equal(req.body.query, 'Summarize architecture')
    assert.equal(req.body.budget, 'high')
    assert.deepEqual(req.body.tags, ['project:kettu'])
    assert.deepEqual(req.body.include, { facts: {} })
    return {
      status: 200,
      body: {
        text: '## Summary\n\nModular plugin architecture.',
        abstained: false,
        based_on: { memories: [{ id: 'm1', text: 'Uses QuickJS sandbox', type: 'world' }] },
        usage: { total_tokens: 420 },
      },
    }
  })

  const out = await plugin.tool('reflect', {
    query: 'Summarize architecture',
    budget: 'high',
    tags: 'project:kettu',
    include_facts: true,
  })
  assert.equal(out.bank_id, 'default')
  assert.match(out.text, /Modular plugin architecture/)
  assert.equal(out.based_on.memories.length, 1)
})

test('custom view ui.message loads nebula graph, mental models, and reflect', async () => {
  const plugin = createHarness((req) => {
    if (req.url.includes('/v1/default/banks?')) {
      return { status: 200, body: { banks: [{ bank_id: 'default', name: 'Default', fact_count: 2 }] } }
    }
    if (req.url.endsWith('/stats')) {
      return { status: 200, body: { total_nodes: 2, total_links: 1, total_observations: 1, total_documents: 1 } }
    }
    if (req.url.includes('/graph?')) {
      return {
        status: 200,
        body: {
          nodes: [
            { data: { id: 'n1', label: 'Kettu Plugin', text: 'Kettu Plugin details', factType: 'observation' } },
            { data: { id: 'n2', label: 'Hindsight API', text: 'Hindsight REST API', factType: 'world' } },
          ],
          edges: [{ data: { id: 'e1', source: 'n1', target: 'n2', linkType: 'semantic', weight: 0.9 } }],
          table_rows: [],
          total_units: 2,
          limit: 220,
        },
      }
    }
    if (req.url.includes('/mental-models')) {
      assert.match(req.url, /detail=content/)
      return {
        status: 200,
        body: {
          items: [
            {
              id: 'mm-1',
              bank_id: 'default',
              name: 'Workspace Conventions',
              source_query: 'What are the developer conventions?',
              content: 'Use **mise** and **uv**.',
              tags: ['global'],
            },
          ],
          total: 1,
        },
      }
    }
    if (req.url.endsWith('/reflect')) {
      return { status: 200, body: { text: 'Grounded reflection.', abstained: false } }
    }
    return { status: 404, body: {} }
  })

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f1',
    params: {},
    locale: 'zh-CN',
    message: { type: 'init', graphMode: 'memory' },
  })

  const stateMsg = plugin.posted.at(-1).message
  assert.equal(stateMsg.type, 'state')
  assert.equal(stateMsg.graph.nodes.length, 2)
  assert.equal(stateMsg.graph.edges.length, 1)
  assert.equal(stateMsg.mentalModels.length, 1)

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f1',
    params: {},
    locale: 'zh-CN',
    message: { type: 'reflect', bankId: 'default', query: 'Explain conventions', budget: 'low' },
  })
  const reflectMsg = plugin.posted.at(-1).message
  assert.equal(reflectMsg.type, 'reflect_result')
  assert.equal(reflectMsg.result.text, 'Grounded reflection.')
})

test('status detail view, overview fallback view, and actions work cleanly', async () => {
  const plugin = createHarness((req) => {
    if (req.url.endsWith('/stats')) {
      return { status: 200, body: { total_nodes: 5, total_links: 4, total_observations: 2, total_documents: 1 } }
    }
    if (req.url.includes('/mental-models')) {
      return { status: 200, body: { items: [], total: 0 } }
    }
    if (req.url.includes('/memories/list')) {
      return { status: 200, body: { items: [{ id: 'm1', text: 'Fact A', fact_type: 'world' }], total: 1 } }
    }
    return { status: 200, body: {} }
  })

  const statusView = await plugin.hook('view.data', { view: 'status', params: {}, locale: 'zh-CN' })
  assert.equal(statusView.title, 'Hindsight 记忆后端')
  assert.equal(statusView.actions.length, 2)

  const testAction = await plugin.hook('action.run', { action: 'test', locale: 'zh-CN' })
  assert.match(testAction.notice, /连接成功/)

  const overview = await plugin.hook('view.data', { view: 'overview', params: {}, locale: 'zh-CN' })
  assert.equal(overview.blocks[0].type, 'stats')
  assert.equal(overview.blocks[0].items[0].value, 5)

  await plugin.hook('action.run', { action: 'open-atlas', locale: 'zh-CN' })
  assert.equal(plugin.opened.at(-1).view, 'nebula')
})

test('custom view handles entity graph, node inspection, and mental model CRUD', async () => {
  const plugin = createHarness((req) => {
    if (req.url.includes('/entities/graph')) {
      return {
        status: 200,
        body: {
          nodes: [{ data: { id: 'ent-1', label: 'Hindsight', mentionCount: 14 } }],
          edges: [],
          total_entities: 1,
          total_edges: 0,
        },
      }
    }
    if (req.url.endsWith('/entities/ent-1')) {
      return {
        status: 200,
        body: {
          id: 'ent-1',
          canonical_name: 'Hindsight',
          mention_count: 14,
          observations: [{ text: 'Hindsight is a graph memory service.' }],
        },
      }
    }
    if (req.url.endsWith('/stats')) {
      return { status: 200, body: { total_nodes: 10, total_links: 5, total_observations: 3 } }
    }
    if (req.method === 'POST' && req.url.endsWith('/mental-models')) {
      return { status: 201, body: { id: 'mm-new', name: 'Architecture', source_query: 'Describe arch' } }
    }
    if (req.method === 'POST' && req.url.endsWith('/mental-models/mm-new/refresh')) {
      return { status: 200, body: { operation_id: 'op-1', status: 'queued' } }
    }
    if (req.method === 'DELETE' && req.url.endsWith('/mental-models/mm-new')) {
      return { status: 200, body: { success: true } }
    }
    if (req.url.includes('/mental-models')) {
      return { status: 200, body: { items: [{ id: 'mm-new', name: 'Architecture', source_query: 'Describe arch' }], total: 1 } }
    }
    return { status: 200, body: {} }
  })

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f2',
    params: {},
    locale: 'en',
    message: { type: 'load_graph', bankId: 'default', graphMode: 'entity' },
  })
  assert.equal(plugin.posted.at(-1).message.type, 'graph_data')
  assert.equal(plugin.posted.at(-1).message.graph.mode, 'entity')
  assert.equal(plugin.posted.at(-1).message.graph.nodes[0].mentionCount, 14)

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f2',
    params: {},
    locale: 'en',
    message: { type: 'inspect_node', bankId: 'default', nodeId: 'ent-1', kind: 'entity' },
  })
  assert.equal(plugin.posted.at(-1).message.type, 'node_detail')
  assert.equal(plugin.posted.at(-1).message.detail.canonical_name, 'Hindsight')

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f2',
    params: {},
    locale: 'en',
    message: {
      type: 'create_mental_model',
      bankId: 'default',
      name: 'Architecture',
      sourceQuery: 'Describe arch',
      tags: ['core'],
      refreshAfterConsolidation: true,
    },
  })
  assert.equal(plugin.posted.at(-1).message.type, 'mental_model_saved')

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f2',
    params: {},
    locale: 'en',
    message: { type: 'refresh_mental_model', bankId: 'default', modelId: 'mm-new' },
  })
  assert.equal(plugin.posted.at(-1).message.type, 'mental_model_refreshed')

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f2',
    params: {},
    locale: 'en',
    message: { type: 'delete_mental_model', bankId: 'default', modelId: 'mm-new' },
  })
  assert.equal(plugin.posted.at(-1).message.type, 'mental_model_deleted')
})

test('memory.delete falls back to document deletion for kettu-* doc IDs on 404', async () => {
  const plugin = createHarness((req) => {
    if (req.method === 'PATCH') return { status: 404, body: { detail: 'Not found' } }
    if (req.method === 'DELETE' && req.url.endsWith('/documents/kettu-global-abc123')) {
      return { status: 200, body: { success: true } }
    }
    return { status: 404, body: {} }
  })

  const res = await plugin.hook('memory.delete', {
    scope: { layer: 'global' },
    id: 'kettu-global-abc123',
  })
  assert.deepEqual(res, { ok: true, deleted: true })
})

test('parseEndpointUrl strips trailing /mcp and status view live-probes connectivity', async () => {
  const plugin = createHarness(
    (req) => {
      assert.equal(req.url, 'https://hs.example.test/serve/v1/default/banks/default/stats')
      return {
        status: 200,
        body: { total_nodes: 123, total_observations: 19, total_links: 80, total_documents: 12 },
      }
    },
    { settings: { endpoint: 'https://hs.example.test/serve/mcp' } },
  )

  const statusView = await plugin.hook('view.data', { view: 'status', params: {}, locale: 'zh-CN' })
  assert.equal(statusView.badges[0].text, '已连通')
  assert.equal(statusView.badges[0].tone, 'success')
  assert.match(statusView.fields[0].value, /已自动去除 \/mcp 后缀/)
  assert.match(statusView.fields.at(-1).value, /123 个记忆节点/)
})

test('memory.getStatus rejects empty 200 /health JSON that lacks Hindsight health status', async () => {
  const plugin = createHarness((req) => {
    if (req.url.endsWith('/stats')) return { status: 404, body: { detail: 'Not found' } }
    if (req.url.endsWith('/health')) return { status: 200, body: {} }
    return { status: 404, body: {} }
  })

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(status.healthy, false)
  assert.match(status.summary, /^invalid_response:/)
})

test('streaming network.open handles multi-part >256KB graph responses cleanly', async () => {
  const payload = JSON.stringify({
    nodes: [
      { data: { id: 'a', label: 'Node A', text: 'A'.repeat(200), factType: 'observation' } },
      { data: { id: 'b', label: 'Node B', text: 'B'.repeat(200), factType: 'world' } },
    ],
    edges: [{ data: { id: 'e1', source: 'a', target: 'b', linkType: 'semantic', weight: 0.9 } }],
    table_rows: [],
    total_units: 2,
    limit: 160,
  })
  const half = Math.floor(payload.length / 2)

  const plugin = createHarness((req) => {
    if (req.url.includes('/graph?')) {
      return {
        status: 200,
        parts: [payload.slice(0, half), payload.slice(half)],
      }
    }
    if (req.url.endsWith('/stats')) {
      return { status: 200, body: { total_nodes: 2777, total_links: 138692, total_observations: 816 } }
    }
    return { status: 200, body: {} }
  })

  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'stream-frame',
    params: {},
    locale: 'zh-CN',
    message: { type: 'load_graph', bankId: 'default', graphMode: 'memory', limit: 160 },
  })
  const msg = plugin.posted.at(-1).message
  assert.equal(msg.type, 'graph_data')
  assert.equal(msg.graph.nodes.length, 2)
  assert.equal(msg.graph.edges.length, 1)
})

test('GET requests retry on transient disconnects and POST /memories retries pre-send TLS drops but not post-send hangs', async () => {
  let getAttempts = 0
  const getPlugin = createHarness((req) => {
    getAttempts++
    if (getAttempts === 1) {
      throw new Error(
        '代理 http://127.0.0.1:7890 无法连接 hs.example.test（Client network socket disconnected before secure TLS connection was established）',
      )
    }
    assert.equal(req.method, 'GET')
    return {
      status: 200,
      body: {
        items: [{ id: 'mem-retry-ok', text: 'Recovered on retry', fact_type: 'world', tags: [] }],
        total: 1,
      },
    }
  })

  const listed = await getPlugin.hook('memory.list', {
    scope: { layer: 'global' },
    offset: 0,
    limit: 10,
  })
  assert.equal(getAttempts, 2)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].id, 'mem-retry-ok')

  let statusAttempts = 0
  const statusPlugin = createHarness(() => {
    statusAttempts++
    if (statusAttempts === 1) {
      throw new Error('read ECONNRESET')
    }
    return { status: 200, body: { total_nodes: 7, total_observations: 2 } }
  })
  const status = await statusPlugin.hook('memory.getStatus', {})
  assert.equal(statusAttempts, 2)
  assert.equal(status.healthy, true)
  assert.equal(status.counts.global, 7)

  // Pre-send TLS disconnect on POST /memories retries safely (zero HTTP bytes reached server).
  let preSendPostAttempts = 0
  const preSendPostPlugin = createHarness((req) => {
    if (req.method === 'POST' && req.url.endsWith('/memories')) {
      preSendPostAttempts++
      if (preSendPostAttempts === 1) {
        throw new Error(
          '代理 http://127.0.0.1:7890 无法连接 hs.example.test（Client network socket disconnected before secure TLS connection was e...）',
        )
      }
      return { status: 200, body: { success: true, bank_id: 'default', items_count: 1, async: false } }
    }
    return { status: 200, body: { items: [], total: 0 } }
  })
  const preSendCreated = await preSendPostPlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'Retry pre-send TLS', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(preSendPostAttempts, 2)
  assert.equal(preSendCreated.ok, true)

  // Mid-flight / post-send socket hang up on POST /memories must NOT blindly re-POST.
  let postHangAttempts = 0
  let lookupAttempts = 0
  const postHangPlugin = createHarness((req) => {
    if (req.method === 'POST' && req.url.endsWith('/memories')) {
      postHangAttempts++
      throw new Error('socket hang up')
    }
    if (req.method === 'GET' && req.url.includes('/memories/list?document_id=')) {
      lookupAttempts++
      return { status: 200, body: { items: [], total: 0 } }
    }
    return { status: 404, body: {} }
  })
  const postHangCreated = await postHangPlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'No re-POST on hang up', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(postHangAttempts, 1)
  assert.equal(lookupAttempts, 1)
  assert.equal(postHangCreated.ok, false)
  assert.equal(postHangCreated.code, 'failed')
})

test('second transient disconnect backs off 250ms and recovers on third attempt', async () => {
  let attempts = 0
  const plugin = createHarness(() => {
    attempts++
    if (attempts <= 2) {
      throw new Error(
        '代理 http://127.0.0.1:7890 无法连接 hs.example.test（Client network socket disconnected before secure TLS connection was e...）',
      )
    }
    return {
      status: 200,
      body: {
        items: [{ id: 'mem-third-try', text: 'Recovered on third try', fact_type: 'world', tags: [] }],
        total: 1,
      },
    }
  })

  const listPromise = plugin.hook('memory.list', {
    scope: { layer: 'global' },
    offset: 0,
    limit: 10,
  })
  await plugin.advance(300)
  const listed = await listPromise
  assert.equal(attempts, 3)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].id, 'mem-third-try')
})

test('idempotent POST recall and reflect retry on transient disconnects and 502/503 responses', async () => {
  let recallAttempts = 0
  const recallTimeouts = []
  const recallPlugin = createHarness((req) => {
    recallAttempts++
    recallTimeouts.push(req.timeoutMs)
    if (recallAttempts === 1) {
      throw new Error('UND_ERR_SOCKET: other side closed')
    }
    if (recallAttempts === 2) {
      return { status: 502, body: { detail: 'Bad Gateway' } }
    }
    return {
      status: 200,
      body: {
        results: [
          { id: 'rec-ok', text: 'Recovered semantic hit', type: 'world', tags: [], scores: { final: 0.9 } },
        ],
      },
    }
  })

  const recallPromise = recallPlugin.hook('memory.list', {
    scope: { layer: 'global' },
    query: 'proxy resilience',
    offset: 0,
    limit: 10,
  })
  await recallPlugin.advance(300)
  const recalled = await recallPromise
  assert.equal(recallAttempts, 3)
  assert.deepEqual(recallTimeouts, [30000, 30000, 29750])
  assert.equal(recalled.items[0].id, 'rec-ok')

  let reflectAttempts = 0
  const reflectPlugin = createHarness(() => {
    reflectAttempts++
    if (reflectAttempts === 1) {
      return { status: 503, body: { detail: 'Service temporarily unavailable' } }
    }
    return { status: 200, body: { text: 'Recovered reflection.', abstained: false } }
  })
  const reflected = await reflectPlugin.tool('reflect', { query: 'test retry' })
  assert.equal(reflectAttempts, 2)
  assert.equal(reflected.text, 'Recovered reflection.')
})

test('memory.create uses 60s sync timeout, supports async retainMode, and reconciles timed-out commits', async () => {
  // 1. Default sync mode uses 60s timeout and async: false.
  let syncTimeout = 0
  let syncAsyncFlag = null
  const syncPlugin = createHarness((req) => {
    if (req.method === 'POST' && req.url.endsWith('/memories')) {
      syncTimeout = req.timeoutMs
      syncAsyncFlag = req.body.async
      return { status: 200, body: { success: true, bank_id: 'default', items_count: 1, async: false } }
    }
    return { status: 200, body: { items: [], total: 0 } }
  })
  const syncRes = await syncPlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'Sync timeout check', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(syncRes.ok, true)
  assert.equal(syncTimeout, 60000)
  assert.equal(syncAsyncFlag, false)

  // 2. Async retainMode sets async: true and skips post-write lookup.
  let asyncLookupCalled = false
  let asyncFlag = null
  const asyncPlugin = createHarness(
    (req) => {
      if (req.method === 'POST' && req.url.endsWith('/memories')) {
        asyncFlag = req.body.async
        return { status: 200, body: { success: true, bank_id: 'default', items_count: 1, async: true } }
      }
      asyncLookupCalled = true
      return { status: 200, body: { items: [], total: 0 } }
    },
    { settings: { retainMode: 'async' } },
  )
  const asyncRes = await asyncPlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'Async write', description: 'Fast', body: 'Queued in background' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(asyncRes.ok, true)
  assert.equal(asyncFlag, true)
  assert.equal(asyncLookupCalled, false)
  assert.match(asyncRes.entry.id, /^kettu-global-/)

  // 3. Timed-out POST /memories reconciles via document_id and succeeds if server committed.
  let capturedDocId = ''
  const reconcilePlugin = createHarness((req) => {
    if (req.method === 'POST' && req.url.endsWith('/memories')) {
      capturedDocId = req.body.items[0].document_id
      throw new Error('通过代理 http://127.0.0.1:7890 连接 hs.example.test 超时，请检查代理是否运行正常')
    }
    if (req.method === 'GET' && req.url.includes('/memories/list?document_id=' + capturedDocId)) {
      return {
        status: 200,
        body: {
          items: [
            {
              id: 'unit-reconciled-1',
              text: 'Reconciled write — Committed on server\n\nBody text',
              fact_type: 'world',
              tags: [],
              metadata: {
                kettu_layer: 'global',
                kettu_title: 'Reconciled write',
                kettu_description: 'Committed on server',
              },
            },
          ],
          total: 1,
        },
      }
    }
    return { status: 404, body: {} }
  })
  const reconciled = await reconcilePlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'Reconciled write', description: 'Committed on server', body: 'Body text' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.entry.id, 'unit-reconciled-1')

  // 4. Timed-out POST /memories returns timeout error when document_id is not found.
  const missedPlugin = createHarness((req) => {
    if (req.method === 'POST' && req.url.endsWith('/memories')) {
      throw new Error('通过代理 http://127.0.0.1:7890 连接 hs.example.test 超时')
    }
    return { status: 200, body: { items: [], total: 0 } }
  })
  const missed = await missedPlugin.hook('memory.create', {
    scope: { layer: 'global' },
    draft: { title: 'Uncommitted timeout', description: 'Desc', body: 'Body' },
    source: { agentId: null, sessionId: null },
  })
  assert.equal(missed.ok, false)
  assert.equal(missed.code, 'timeout')
})

test('localized Chinese timeout errors map to timeout code and do not retry', async () => {
  let attempts = 0
  const plugin = createHarness(() => {
    attempts++
    throw new Error('通过代理 http://127.0.0.1:7890 连接 hs.example.test 超时，请检查代理是否运行正常')
  })

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(attempts, 1)
  assert.equal(status.healthy, false)
  assert.match(status.summary, /^timeout:/)
})

test('per_scope_bank preserves :: in bankIdTemplate and supports {projectName} and {botName} with fallbacks', async () => {
  const seenUrls = []
  const projectPlugin = createHarness(
    (req) => {
      seenUrls.push(req.url)
      return { status: 200, body: { items: [], total: 0 } }
    },
    {
      settings: {
        bankStrategy: 'per_scope_bank',
        bankIdTemplate: 'coding-agent::{projectName}',
      },
    },
  )

  await projectPlugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'proj-hash-1', projectName: 'my-repo' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    seenUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/coding-agent%3A%3Amy-repo/memories/list?limit=10&offset=0',
  )

  await projectPlugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'proj-hash-2', projectName: 'My / Repo' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    seenUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/coding-agent%3A%3AMy-Repo/memories/list?limit=10&offset=0',
  )

  // Empty or non-ASCII projectName falls back to sanitized projectKey instead of 'default'.
  await projectPlugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'my/key-1', projectName: '' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    seenUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/coding-agent%3A%3Amy-key-1/memories/list?limit=10&offset=0',
  )

  await projectPlugin.hook('memory.list', {
    scope: { layer: 'project', projectKey: 'my/key-2', projectName: '我的项目' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    seenUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/coding-agent%3A%3Amy-key-2/memories/list?limit=10&offset=0',
  )

  const botUrls = []
  const botPlugin = createHarness(
    (req) => {
      botUrls.push(req.url)
      return { status: 200, body: { items: [], total: 0 } }
    },
    {
      settings: {
        bankStrategy: 'per_scope_bank',
        bankIdTemplate: 'agent::{botName}',
      },
    },
  )

  await botPlugin.hook('memory.list', {
    scope: { layer: 'bot', botId: 'bot-42', botName: 'Ops Bot' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    botUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/agent%3A%3AOps-Bot/memories/list?limit=10&offset=0',
  )

  await botPlugin.hook('memory.list', {
    scope: { layer: 'bot', botId: 'bot-42', botName: '小助理' },
    offset: 0,
    limit: 10,
  })
  assert.equal(
    botUrls.at(-1),
    'https://hs.example.test/server/v1/default/banks/agent%3A%3Abot-42/memories/list?limit=10&offset=0',
  )

  // Invalid literal path separators in template are rejected by validateBankId.
  const badTemplatePlugin = createHarness(
    () => ({ status: 200, body: { items: [], total: 0 } }),
    {
      settings: {
        bankStrategy: 'per_scope_bank',
        bankIdTemplate: 'bad/slash::{projectName}',
      },
    },
  )
  await assert.rejects(
    () =>
      badTemplatePlugin.hook('memory.list', {
        scope: { layer: 'project', projectKey: 'proj-1', projectName: 'repo' },
        offset: 0,
        limit: 10,
      }),
    /invalid_params/,
  )
})

test('update_mental_model preserves existing trigger fields and omits trigger when unchanged', async () => {
  const existingTrigger = {
    refresh_after_consolidation: true,
    mode: 'delta',
    fact_types: ['world', 'experience'],
    tags_match: 'any_strict',
    exclude_mental_models: true,
    recall_max_tokens: 8192,
    budget: 'high',
  }
  const patchBodies = []
  let detailGets = 0

  const plugin = createHarness((req) => {
    if (req.method === 'GET' && req.url.includes('/mental-models/mm-rich?detail=content')) {
      detailGets++
      return {
        status: 200,
        body: {
          id: 'mm-rich',
          name: 'Managed Knowledge Page',
          source_query: 'Original query',
          tags: ['project:app'],
          trigger: existingTrigger,
        },
      }
    }
    if (req.method === 'PATCH' && req.url.endsWith('/mental-models/mm-rich')) {
      patchBodies.push(req.body)
      return { status: 200, body: { id: 'mm-rich' } }
    }
    if (req.method === 'GET' && req.url.includes('/mental-models?')) {
      return { status: 200, body: { items: [{ id: 'mm-rich', name: 'Updated', trigger: existingTrigger }], total: 1 } }
    }
    return { status: 404, body: {} }
  })

  // 1. Omitting refreshAfterConsolidation does not fetch detail and omits trigger from PATCH.
  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f-mm',
    params: {},
    locale: 'en',
    message: {
      type: 'update_mental_model',
      bankId: 'default',
      modelId: 'mm-rich',
      name: 'Renamed Only',
      sourceQuery: 'Original query',
      tags: ['project:app'],
    },
  })
  assert.equal(detailGets, 0)
  assert.equal('trigger' in patchBodies[0], false)

  // 2. Passing the same refreshAfterConsolidation value omits trigger from PATCH.
  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f-mm',
    params: {},
    locale: 'en',
    message: {
      type: 'update_mental_model',
      bankId: 'default',
      modelId: 'mm-rich',
      name: 'Same Trigger Flag',
      sourceQuery: 'Original query',
      tags: ['project:app'],
      refreshAfterConsolidation: true,
    },
  })
  assert.equal(detailGets, 1)
  assert.equal('trigger' in patchBodies[1], false)

  // 3. Toggling refreshAfterConsolidation merges into existing trigger without dropping fields.
  await plugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f-mm',
    params: {},
    locale: 'en',
    message: {
      type: 'update_mental_model',
      bankId: 'default',
      modelId: 'mm-rich',
      name: 'Toggled Trigger Flag',
      sourceQuery: 'Original query',
      tags: ['project:app'],
      refreshAfterConsolidation: false,
    },
  })
  assert.equal(detailGets, 2)
  assert.deepEqual(patchBodies[2].trigger, {
    ...existingTrigger,
    refresh_after_consolidation: false,
  })
})

test('reflect tool defaults timeout to 60s and honors configurable reflectTimeoutSeconds', async () => {
  const seenTimeouts = []
  const makePlugin = (reflectTimeoutSeconds) =>
    createHarness(
      (req) => {
        seenTimeouts.push(req.timeoutMs)
        return { status: 200, body: { text: 'ok', abstained: false } }
      },
      reflectTimeoutSeconds === undefined ? {} : { settings: { reflectTimeoutSeconds } },
    )

  await makePlugin(undefined).tool('reflect', { query: 'default timeout' })
  assert.equal(seenTimeouts.at(-1), 60000)

  const customPlugin = makePlugin('120')
  await customPlugin.tool('reflect', { query: 'custom timeout' })
  assert.equal(seenTimeouts.at(-1), 120000)

  await customPlugin.emit('ui.message', {
    view: 'nebula',
    frame: 'f-ref',
    params: {},
    locale: 'en',
    message: { type: 'reflect', bankId: 'default', query: 'ui custom timeout', budget: 'mid' },
  })
  assert.equal(seenTimeouts.at(-1), 120000)

  await makePlugin('5').tool('reflect', { query: 'clamped low' })
  assert.equal(seenTimeouts.at(-1), 10000)

  await makePlugin('999').tool('reflect', { query: 'clamped high' })
  assert.equal(seenTimeouts.at(-1), 300000)

  await makePlugin('not-a-number').tool('reflect', { query: 'invalid fallback' })
  assert.equal(seenTimeouts.at(-1), 60000)
})




