const express = require('express')
const cors = require('cors')
const path = require('path')
const fs = require('fs')
const zlib = require('zlib')
require('dotenv').config()

let db
try {
  db = require('./config/db')
} catch {
  // Graceful fallback if config/db.js is missing
}

const app = express()
app.set('etag', false)
const PORT = process.env.PORT || 5000

// Disable caching on all API routes so live polling never receives stale 304 responses
// Also gzip large JSON payloads (> 2 KB) when supported by client to reduce transfer lag
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')

  const acceptEncoding = String(req.headers['accept-encoding'] || '')
  if (!acceptEncoding.includes('gzip')) return next()

  const origJson = res.json.bind(res)
  res.json = (body) => {
    const jsonStr = JSON.stringify(body)
    if (!jsonStr || jsonStr.length < 2048) {
      return origJson(body)
    }
    zlib.gzip(jsonStr, (err, compressed) => {
      if (err || res.headersSent) {
        return origJson(body)
      }
      res.set('Content-Encoding', 'gzip')
      res.set('Content-Type', 'application/json; charset=utf-8')
      res.set('Vary', 'Accept-Encoding')
      res.send(compressed)
    })
  }
  next()
})

// JSON request parsing (with 50MB payload limit for file attachments)
app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ extended: true, limit: '50mb' }))

// Ensure backend data and upload directories exist
const dataDir = path.join(__dirname, 'data')
const uploadDir = path.join(__dirname, 'uploads', 'documents')
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true })

// Serve static uploaded documents
app.use('/uploads', express.static(path.join(__dirname, 'uploads')))

// CORS configured for all local development ports (5173, 5174, 5175, etc.) and explicit origins
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174')
  .split(',')
  .map((origin) => origin.trim())

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. curl, mobile apps, Postman)
      if (!origin) return callback(null, true)

      // Allow any localhost / 127.0.0.1 development port automatically
      if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, true)
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true)
      }
      return callback(new Error(`CORS blocked: Origin ${origin} not permitted`))
    },
    credentials: true,
  })
)

// GET /api/health — Verify backend availability
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'LegalCase Backend API',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  })
})

// GET /api/db-health — Verify MySQL database connectivity safely
app.get('/api/db-health', async (req, res) => {
  if (!db) {
    try {
      db = require('./config/db')
    } catch {
      return res.status(500).json({
        status: 'error',
        database: 'disconnected',
        message: 'Database configuration not loaded',
        timestamp: new Date().toISOString(),
      })
    }
  }

  try {
    const [rows] = await db.query('SELECT 1 AS connected')
    if (rows && rows.length > 0 && rows[0].connected === 1) {
      return res.status(200).json({
        status: 'ok',
        database: 'connected',
        targetDatabase: process.env.DB_NAME || 'legalcase_db',
        timestamp: new Date().toISOString(),
      })
    }
    return res.status(500).json({
      status: 'error',
      database: 'unexpected_result',
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    // Avoid exposing credentials or sensitive database details
    return res.status(500).json({
      status: 'error',
      database: 'disconnected',
      message: 'Failed to connect to MySQL database',
      code: error.code || 'DB_CONNECTION_ERROR',
      timestamp: new Date().toISOString(),
    })
  }
})

// Mount Modular Business API Routes
const apiRoutes = require('./routes/api')
app.use('/api', apiRoutes)

// Safe error handler (avoids exposing stack traces or crashing)
app.use((err, req, res, next) => {
  if (err && err.message && err.message.includes('CORS')) {
    return res.status(403).json({
      status: 'error',
      message: err.message,
    })
  }
  res.status(500).json({
    status: 'error',
    message: 'Internal server error',
  })
})

async function syncNewTablesToSchemaFile(database) {
  try {
    const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql')
    if (!fs.existsSync(schemaPath)) return

    let schemaContent = fs.readFileSync(schemaPath, 'utf8')
    const [tables] = await database.query('SHOW TABLES')
    if (!Array.isArray(tables) || tables.length === 0) return

    const key = Object.keys(tables[0])[0]
    const additions = []

    for (const row of tables) {
      const tableName = String(row[key] || '').trim()
      if (!tableName) continue
      const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const existsRegex = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?\`?${escaped}\`?\\s*\\(`, 'i')
      if (existsRegex.test(schemaContent)) continue

      const [createRows] = await database.query(`SHOW CREATE TABLE \`${tableName}\``)
      const createSql = createRows && createRows[0] && (createRows[0]['Create Table'] || createRows[0]['CREATE TABLE'])
      if (createSql) {
        const safeSql = String(createSql).replace(/^CREATE TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ')
        additions.push(
          `\n-- ---------------------------------------------------------------------\n` +
          `-- Auto-Synced Table: ${tableName}\n` +
          `-- ---------------------------------------------------------------------\n` +
          `${safeSql};\n`
        )
      }
    }

    if (additions.length > 0) {
      fs.appendFileSync(schemaPath, additions.join(''), 'utf8')
      console.log(`Auto-synced ${additions.length} new table(s) to db/schema.sql`)
    }
  } catch (err) {
    console.warn('Schema auto-sync skipped:', err.message)
  }
}

if (require.main === module) {
  app.listen(PORT, async () => {
    console.log(`LegalCase Backend Server running on port ${PORT}`)
    try {
      if (db) {
        const [rows] = await db.query('SELECT 1 AS connected')
        const [dbInfo] = await db.query('SELECT DATABASE() AS currentDb')
        const currentDb = dbInfo && dbInfo[0] ? dbInfo[0].currentDb : (process.env.DB_NAME || 'railway')
        const connHost = process.env.MYSQL_URL ? 'Live Railway (reseau.proxy.rlwy.net)' : `${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 3306}`
        console.log(`MySQL Database '${currentDb}' connected successfully via ${connHost}`)
        await syncNewTablesToSchemaFile(db)
      }
    } catch (err) {
      console.error('MySQL Database connection error:', err.message)
    }
  })
}

module.exports = app
