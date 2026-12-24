// Load user data and verify admin access
async function loadUserData() {
  try {
    const response = await fetch('/api/me')
    if (response.status === 401) {
      window.location.href = '/?error=unauthorized'
      return
    }

    const data = await response.json()
    document.getElementById('user-handle').textContent = data.handle

  } catch (error) {
    console.error('Error loading user data:', error)
    window.location.href = '/?error=unauthorized'
  }
}

// Function to show toast messages
function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.remove('show', 'error');

  if (isError) {
    toast.classList.add('error');
  }

  toast.classList.add('show');

  setTimeout(() => {
    toast.classList.remove('show');
  }, 3000);
}

// Convert Bluesky post URL to AT Protocol URI
async function convertPostUrlToUri(url) {
  // Parse Bluesky URL format: https://bsky.app/profile/handle/post/rkey
  const urlPattern = /https:\/\/bsky\.app\/profile\/([^\/]+)\/post\/([^\/\?]+)/
  const match = url.match(urlPattern)
  
  if (!match) {
    throw new Error('Invalid Bluesky post URL format')
  }
  
  const [, handle, rkey] = match
  
  try {
    // Resolve handle to DID
    const resolveResponse = await fetch(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`)
    
    if (!resolveResponse.ok) {
      throw new Error('Could not resolve handle to DID')
    }
    
    const resolveData = await resolveResponse.json()
    const did = resolveData.did
    
    if (!did) {
      throw new Error('No DID found for handle')
    }
    
    // Construct AT URI
    const atUri = `at://${did}/app.bsky.feed.post/${rkey}`
    return atUri
  } catch (error) {
    throw new Error(`Failed to convert URL: ${error.message}`)
  }
}

// Timeline form handler
document.getElementById('timeline-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target
  const handle = form.handle.value.trim()
  
  if (!handle) {
    showToast('Please enter a handle', true)
    return
  }
  
  // Open in new tab
  window.open(`/showTimeline/${encodeURIComponent(handle)}`, '_blank')
})

// Feed form handler  
document.getElementById('feed-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target
  const shortname = form.shortname.value
  const handle = form.handle.value.trim()
  
  if (!shortname || !handle) {
    showToast('Please select a feed algorithm and enter a handle', true)
    return
  }
  
  // Open in new tab
  window.open(`/showFeed/${encodeURIComponent(shortname)}/${encodeURIComponent(handle)}`, '_blank')
})

// Populate actor form handler
document.getElementById('populate-actor-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target
  const didsText = form.dids.value.trim()
  
  if (!didsText) {
    showToast('Please enter at least one DID', true)
    return
  }
  
  const dids = didsText.split('\n').map(did => did.trim()).filter(did => did)
  
  if (dids.length === 0) {
    showToast('Please enter at least one valid DID', true)
    return
  }
  
  // Validate DIDs
  for (const did of dids) {
    if (!did.startsWith('did:')) {
      showToast(`Invalid DID format: ${did}. DIDs must start with "did:"`, true)
      return
    }
  }
  
  try {
    const response = await fetch('/jobs/populate-actor/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dids })
    })
    
    if (response.ok) {
      showToast(`${dids.length} populate-actor job(s) created successfully`)
      form.reset()
    } else {
      const data = await response.json()
      showToast(`Error creating jobs: ${data.error}`, true)
    }
  } catch (error) {
    console.error('Error creating populate-actor jobs:', error)
    showToast('Error creating jobs', true)
  }
})

// Logout form handler
document.getElementById('logout-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  try {
    await fetch('/logout', { method: 'POST' })
    window.location.href = '/'
  } catch (error) {
    console.error('Error during logout:', error)
    showToast('Error during logout', true)
  }
})

// News post form handler
document.getElementById('news-post-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target
  const postUri = form.post_uri.value.trim()
  const shortname = form.shortname.value
  
  if (!postUri || !shortname) {
    showToast('Please enter a post URI and select a feed', true)
    return
  }
  
  if (!postUri.startsWith('at://')) {
    showToast('Post URI must start with "at://"', true)
    return
  }
  
  try {
    const response = await fetch('/api/news-post', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ post_uri: postUri, shortname })
    })
    
    if (response.ok) {
      const data = await response.json()
      showToast(`News post created for ${data.count} actors`)
      form.reset()
    } else {
      const data = await response.json()
      showToast(`Error creating news post: ${data.error}`, true)
    }
  } catch (error) {
    console.error('Error creating news post:', error)
    showToast('Error creating news post', true)
  }
})

// Handle URL to URI conversion
let conversionTimeout = null

document.getElementById('news-post-url').addEventListener('input', async (e) => {
  const url = e.target.value.trim()
  const uriField = document.getElementById('news-post-uri')
  
  // Clear any existing timeout
  if (conversionTimeout) {
    clearTimeout(conversionTimeout)
  }
  
  // Clear URI field if URL is empty
  if (!url) {
    uriField.value = ''
    return
  }
  
  // Basic URL format check
  if (!url.startsWith('https://bsky.app/profile/') || !url.includes('/post/')) {
    return
  }
  
  // Show loading state
  uriField.value = 'Converting...'
  uriField.style.backgroundColor = 'var(--subtle-background)'
  
  // Debounced conversion after 500ms
  conversionTimeout = setTimeout(async () => {
    try {
      const atUri = await convertPostUrlToUri(url)
      uriField.value = atUri
      uriField.style.backgroundColor = 'var(--success-background)'
      showToast('URL converted to AT URI successfully')
    } catch (error) {
      console.warn('URL conversion failed:', error)
      uriField.value = ''
      uriField.style.backgroundColor = 'var(--danger-background)'
      showToast(`Conversion failed: ${error.message}`, true)
    }
  }, 500)
})

// Reset styling when URI field is manually edited
document.getElementById('news-post-uri').addEventListener('input', (e) => {
  e.target.style.backgroundColor = ''
})

// Load initial data
loadUserData()
// Jetstream instances
function formatLag(ms) {
  if (ms === null || ms === undefined) return '—'
  if (ms < 120000) return `${Math.round(ms / 1000)}s`
  if (ms < 7200000) return `${Math.round(ms / 60000)}m`
  return `${(ms / 3600000).toFixed(1)}h`
}

// The worker commits a batch about every 10s, so a healthy lag stays well under a minute.
function lagLevel(ms) {
  if (ms === null || ms === undefined) return 'unknown'
  if (ms < 120000) return 'ok'
  if (ms < 900000) return 'warn'
  return 'bad'
}

let jetstreamMeasurements = {}

async function loadJetstream() {
  const response = await fetch('/api/jetstream')
  if (!response.ok) {
    document.getElementById('jetstream-status').textContent = 'Could not load jetstream status'
    return
  }
  const { active, contentLagMs, lastError, sources } = await response.json()
  const activeSource = sources.find((src) => src.service === active)
  document.getElementById('worker-lag-value').textContent = formatLag(contentLagMs)
  document.getElementById('worker-lag').dataset.level = lagLevel(contentLagMs)
  document.getElementById('jetstream-status').textContent =
    `worker lag, reading from ${activeSource ? activeSource.label : active}`
  const workerError = document.getElementById('worker-error')
  workerError.hidden = !lastError
  workerError.textContent = lastError ? `Stuck on a batch: ${lastError}` : ''

  const body = document.getElementById('jetstream-sources')
  body.replaceChildren(...sources.map((src) => {
    const row = document.createElement('tr')
    const name = document.createElement('td')
    name.textContent = src.label
    const lag = document.createElement('td')
    const measurement = jetstreamMeasurements[src.service]
    lag.textContent = measurement ? (measurement.error ? 'error' : formatLag(measurement.lagMs)) : '—'
    if (measurement?.error) lag.title = measurement.error
    const action = document.createElement('td')
    if (src.service === active) {
      action.textContent = 'active'
    } else {
      const button = document.createElement('button')
      button.className = 'compact-button'
      button.textContent = 'Switch'
      button.addEventListener('click', () => switchJetstream(src, button))
      action.appendChild(button)
    }
    row.append(name, lag, action)
    return row
  }))
}

async function switchJetstream(src, button) {
  if (!confirm(`Switch the worker to ${src.label}?`)) return
  button.disabled = true
  button.textContent = 'Switching…'
  try {
    const response = await fetch('/api/jetstream/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: src.service }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Switch failed')
    showToast(`Switched to ${src.label} (lag ${formatLag(data.lagMs)}); the worker picks it up within a few seconds`)
  } catch (error) {
    showToast(error.message, true)
  }
  await loadJetstream()
}

document.getElementById('jetstream-measure').addEventListener('click', async (e) => {
  const button = e.target
  button.disabled = true
  button.textContent = 'Measuring…'
  try {
    const response = await fetch('/api/jetstream/measure', { method: 'POST' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Measuring failed')
    jetstreamMeasurements = Object.fromEntries(data.measurements.map((m) => [m.service, m]))
    await loadJetstream()
  } catch (error) {
    showToast(error.message, true)
  } finally {
    button.disabled = false
    button.textContent = 'Measure lag'
  }
})

loadJetstream()
setInterval(loadJetstream, 30000)

// Problem records
function element(tag, { className, text, title } = {}, ...children) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  if (title) el.title = title
  el.append(...children)
  return el
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function actionButton(text, action) {
  const button = element('button', { className: 'compact-button', text })
  button.type = 'button'
  button.addEventListener('click', async () => {
    button.disabled = true
    try {
      await action()
    } catch (error) {
      showToast(error.message, true)
    } finally {
      button.disabled = false
    }
  })
  return button
}

async function api(path, body) {
  const response = await fetch(path, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Request failed')
  return data
}

function renderExample({ uri, cid, schema_error, outline, failed_at }) {
  const content = element('pre', { className: 'problem-outline', text: outline })
  const view = actionButton('View record', async () => {
    const { record } = await api(`/api/problems/record?uri=${encodeURIComponent(uri)}`)
    if (!record) {
      content.textContent = `No longer available from its author's server.\n\n${outline}`
    } else {
      const edited = cid && record.cid !== cid ? 'Edited since it was skipped.\n\n' : ''
      content.textContent = edited + JSON.stringify(record.value, null, 2)
    }
  })
  return element('div', { className: 'problem-example' },
    element('div', { className: 'problem-uri', text: uri }),
    element('div', { className: 'help-text', text: `${new Date(failed_at).toLocaleString()} · ${schema_error ? `Invalid: ${schema_error}` : "Valid by Bluesky's schema"}` }),
    content,
    view)
}

function renderProblem({ error, ignored, records, accounts, recentAccounts, firstSeen, lastSeen, examples }, alertAccounts) {
  const alerting = !ignored && recentAccounts >= alertAccounts
  const summary = element('summary', {},
    element('span', { className: 'problem-error', text: error }),
    element('span', {
      className: 'help-text',
      text: records === 0 ? 'Nothing saved' : `${plural(accounts, 'account')} (${recentAccounts} in the last day), ${plural(records, 'record')}`,
    }))
  if (alerting || ignored) summary.append(element('span', { className: 'problem-tag', text: alerting ? 'alerting' : 'ignored' }))

  const actions = element('div', { className: 'problem-actions' },
    actionButton(ignored ? 'Stop ignoring' : 'Ignore', async () => {
      await api('/api/problems/ignore', { error, ignored: !ignored })
      await loadProblems()
    }))
  if (records > 0) {
    actions.append(actionButton('Retry', async () => {
      await api('/api/problems/retry', { error })
      showToast('Retrying in the background; records that work now will leave the list')
    }))
  }

  const details = element('details', { className: `problem${alerting ? ' alerting' : ''}` }, summary, actions)
  details.dataset.error = error
  if (records > 0) {
    details.append(element('p', {
      className: 'help-text',
      text: `First seen ${new Date(firstSeen).toLocaleString()}, last seen ${new Date(lastSeen).toLocaleString()}. Latest ${plural(examples.length, 'record')}:`,
    }))
  }
  details.append(...examples.map(renderExample))
  return details
}

async function loadProblems() {
  const container = document.getElementById('problems')
  try {
    const { settings, problems } = await api('/api/problems')
    const open = new Set([...container.querySelectorAll('details[open]')].map((details) => details.dataset.error))
    container.replaceChildren(...problems.map((problem) => {
      const details = renderProblem(problem, settings.alert_accounts)
      details.open = open.has(problem.error)
      return details
    }))
    if (problems.length === 0) container.textContent = 'None in the last 30 days.'

    const form = document.getElementById('problem-settings')
    for (const [name, value] of Object.entries(settings)) form.elements[name].value = value
  } catch (error) {
    container.textContent = `Could not load problem records: ${error.message}`
  }
}

document.getElementById('problem-settings').addEventListener('submit', async (e) => {
  e.preventDefault()
  const fields = [...new FormData(e.target)].map(([name, value]) => [name, Number(value)])
  try {
    await api('/api/problems/settings', Object.fromEntries(fields))
    showToast('Settings saved')
    await loadProblems()
  } catch (error) {
    showToast(error.message, true)
  }
})

loadProblems()
