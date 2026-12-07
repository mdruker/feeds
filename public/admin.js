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
  uriField.style.backgroundColor = '#f8f9fa'
  
  // Debounced conversion after 500ms
  conversionTimeout = setTimeout(async () => {
    try {
      const atUri = await convertPostUrlToUri(url)
      uriField.value = atUri
      uriField.style.backgroundColor = '#e8f5e8' // Light green
      showToast('URL converted to AT URI successfully')
    } catch (error) {
      console.warn('URL conversion failed:', error)
      uriField.value = ''
      uriField.style.backgroundColor = '#ffe6e6' // Light red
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
  const { active, contentLagMs, sources } = await response.json()
  const activeSource = sources.find((src) => src.service === active)
  document.getElementById('worker-lag-value').textContent = formatLag(contentLagMs)
  document.getElementById('worker-lag').dataset.level = lagLevel(contentLagMs)
  document.getElementById('jetstream-status').textContent =
    `worker lag, reading from ${activeSource ? activeSource.label : active}`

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
