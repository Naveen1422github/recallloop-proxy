import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import fetch from 'node-fetch'
import path from 'path'
import { fileURLToPath } from 'url'
import { rateLimit } from 'express-rate-limit'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Try to load from project root first (dev), then local if not found
dotenv.config({ path: path.join(__dirname, '../.env') })

const app = express()

// Primary abuse defense: Rate limiting
// Set 'trust proxy' so we get the real client IP behind Render/Railway/etc.
app.set('trust proxy', 1)

const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000'), // default 1 minute
  max: parseInt(process.env.RATE_LIMIT_MAX || '30'), // limit each IP to 30 requests per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Rate limit exceeded' },
  skip: (req) => req.method === 'OPTIONS' || req.path === '/healthz'
})

app.use(limiter)

// Origin check (defense-in-depth)
const allowedOrigin = process.env.ALLOWED_ORIGIN || '*'
app.use(cors({
  origin: (origin, callback) => {
    // allow requests with no origin (like mobile apps or curl) or matching the env origin
    if (!origin || allowedOrigin === '*' || origin === allowedOrigin || origin.startsWith('chrome-extension://')) {
      callback(null, true)
    } else {
      console.warn(`[Proxy] CORS blocked origin: ${origin}`)
      callback(new Error('Not allowed by CORS'))
    }
  }
}))

app.use(express.json())

const PORT = process.env.PORT || 8787
const GROQ_API_KEY = process.env.GROQ_API_KEY || process.env.GROK_API_KEY
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama3-70b-8192'
const GROQ_API_URL = process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions'
const APP_SHARED_TOKEN = process.env.APP_SHARED_TOKEN
const MAX_SEL_TEXT = parseInt(process.env.MAX_SEL_TEXT || '2000')
const MAX_CUSTOM_PROMPT = parseInt(process.env.MAX_CUSTOM_PROMPT || '1000')

const LENS_PROMPTS = {
  word: 'Define the term/phrase in the reader\'s selection, plainly.',
  sentence: 'Rephrase the selection in plain language.',
  idea: 'Explain the underlying idea the selection expresses.',
  argument: 'Explain how the selection functions in the author\'s argument.'
}

const VERBS = {
  word: 'Define',
  sentence: 'Rephrase',
  idea: 'Explain',
  argument: 'Examine'
}

// Uptime check
app.get('/healthz', (req, res) => res.json({ ok: true }))

app.post('/api/lens', async (req, res) => {
  // Optional shared token check
  if (APP_SHARED_TOKEN && req.headers['x-app-token'] !== APP_SHARED_TOKEN) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' })
  }

  const { lensKey, selText, customPrompt, lensVerb, reinforceWords } = req.body

  // Input validation
  if (!lensKey || typeof selText !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing lensKey or invalid selText' })
  }

  const trimmedSel = selText.trim()
  if (trimmedSel.length < 3) {
    return res.status(400).json({ ok: false, error: 'Selection too short' })
  }
  if (trimmedSel.length > MAX_SEL_TEXT) {
    return res.status(400).json({ ok: false, error: 'Selection exceeds maximum length' })
  }

  let instruction = customPrompt || LENS_PROMPTS[lensKey]
  if (!instruction) {
    return res.status(400).json({ ok: false, error: 'Invalid lensKey' })
  }

  if (customPrompt) {
    if (typeof customPrompt !== 'string' || customPrompt.length > MAX_CUSTOM_PROMPT) {
      return res.status(400).json({ ok: false, error: 'Invalid custom prompt length' })
    }
    instruction = customPrompt.trim()
  }

  let sanitizedReinforce = []
  if (Array.isArray(reinforceWords)) {
    const cleaned = reinforceWords
      .map((w) => (typeof w === 'string' ? w.trim() : ''))
      .filter((w) => w.length > 0 && w.length <= 100)

    const seen = new Set()
    for (const w of cleaned) {
      const lower = w.toLowerCase()
      if (!seen.has(lower)) {
        seen.add(lower)
        sanitizedReinforce.push(w)
      }
    }
    if (sanitizedReinforce.length > 50) {
      sanitizedReinforce = sanitizedReinforce.slice(0, 50)
    }
  }

  let userPrompt = `${instruction}\n\nSelection: "${trimmedSel}"`
  if (sanitizedReinforce.length > 0) {
    userPrompt += `\n\nWhen natural and relevant, reuse these words the reader is learning: ${sanitizedReinforce.join(', ')}. Never force them or distort the answer.`
  }

  try {
    const response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          {
            role: 'system',
            content: 'You are a concise reading-tutor persona. Provide short responses (a few sentences).'
          },
          {
            role: 'user',
            content: userPrompt
          }
        ],
        temperature: 0.7,
        max_tokens: 500
      })
    })

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      console.error('Groq API Error:', response.status, errorData)
      return res.status(response.status).json({ ok: false, error: 'AI provider error' })
    }

    const data = await response.json()
    const body = data.choices[0].message.content
    const verb = (typeof lensVerb === 'string' ? lensVerb : null) || VERBS[lensKey] || 'Lens'

    res.json({
      ok: true,
      data: {
        head: verb,
        kind: verb,
        body: body
      }
    })
  } catch (error) {
    console.error('Proxy Error:', error)
    res.status(500).json({ ok: false, error: 'Internal server error' })
  }
})

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Proxy server running at http://0.0.0.0:${PORT}`)
})
