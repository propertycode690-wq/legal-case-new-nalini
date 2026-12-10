const express = require('express')
const router = express.Router()
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const db = require('../config/db')

const DATA_DIR = path.join(__dirname, '..', 'data')
const UPLOADS_DOCS_DIR = path.join(__dirname, '..', 'uploads', 'documents')

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}
ensureDir(DATA_DIR)
ensureDir(UPLOADS_DOCS_DIR)

function readJsonFile(filePath, defaultVal = []) {
  try {
    if (!fs.existsSync(filePath)) return defaultVal
    const content = fs.readFileSync(filePath, 'utf8')
    return JSON.parse(content || '[]')
  } catch (e) {
    return defaultVal
  }
}

function writeJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
  } catch (e) {
    console.error(`Error writing to ${filePath}:`, e)
  }
}

// Table name normalization map to guarantee all queries match lowercase database tables on Linux/Railway
const KNOWN_TABLES = [
  'clientmaster', 'casemaster', 'casenext', 'billing', 'payment',
  'expenseheadmaster', 'expense', 'waitinglist', 'announcements', 'clientinformation',
  'advocate_settings', 'client_extra_contacts'
]
const TABLE_REGEX = new RegExp(`\\b(${KNOWN_TABLES.join('|')})\\b`, 'gi')

// Helper function to execute query safely across Windows and Linux
async function query(sql, params = []) {
  const normalizedSql = typeof sql === 'string'
    ? sql.replace(TABLE_REGEX, (match) => match.toLowerCase())
    : sql
  const [rows] = await db.query(normalizedSql, params)
  return rows
}

// =====================================================================
// 1. CLIENT MASTER APIS
// =====================================================================
let clientExtraReady = false
async function ensureClientExtraTable() {
  if (clientExtraReady) return
  await query(`
    CREATE TABLE IF NOT EXISTS client_extra_contacts (
      ClientId INT PRIMARY KEY,
      OtherPhonesJson TEXT,
      OtherRefsJson TEXT
    )
  `)
  clientExtraReady = true
}

function parseJsonArr(raw) {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

router.get('/clients', async (req, res) => {
  try {
    await ensureClientExtraTable()
    await ensureWaitingListFeeColumn()
    const rows = await query(`
      SELECT c.*, ex.OtherPhonesJson, ex.OtherRefsJson
      FROM clientmaster c
      LEFT JOIN client_extra_contacts ex ON ex.ClientId = c.ID
      ORDER BY c.ID DESC
    `)
    const clients = rows.map((r) => {
      const otherPhones = parseJsonArr(r.OtherPhonesJson)
      const otherReferences = parseJsonArr(r.OtherRefsJson)
      const firstOtherPhone = otherPhones.find((p) => p && p.phone)?.phone || ''
      return {
        id: String(r.ID),
        name: r.ClientName || '',
        relation: r.So || '',
        address: r.Address || '',
        phone: r.PhoneNo || '',
        extraPhone: firstOtherPhone,
        otherPhones,
        referenceName: r.RefName || '',
        referencePhone: r.RefPhNo || '',
        otherReferences,
        fees: Number(r.ConFees || 0),
        date: r.ClientDate || '',
        createdAt: r.created_at,
      }
    })
    res.json(clients)
  } catch (err) {
    console.error('Error fetching clients:', err)
    res.status(500).json({ error: 'Failed to fetch clients' })
  }
})

router.post('/clients', async (req, res) => {
  try {
    await ensureClientExtraTable()
    await ensureWaitingListFeeColumn()
    const { name, relation, address, phone, referenceName, referencePhone, fees, date, otherPhones, otherReferences } = req.body
    const [maxRow] = await query('SELECT COALESCE(MAX(ID), 0) + 1 AS nextId FROM clientmaster')
    const nextId = maxRow ? maxRow.nextId : 1

    await query(
      'INSERT INTO clientmaster (ID, ClientName, So, Address, PhoneNo, RefName, RefPhNo, ConFees, ClientDate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [nextId, name || '', relation || '', address || '', phone || '', referenceName || '', referencePhone || '', Number(fees || 0), date || '']
    )

    const cleanPhones = Array.isArray(otherPhones) ? otherPhones.filter((p) => p && (p.name || p.phone)) : []
    const cleanRefs = Array.isArray(otherReferences) ? otherReferences.filter((r) => r && (r.name || r.phone)) : []
    if (cleanPhones.length > 0 || cleanRefs.length > 0) {
      await query(
        'INSERT INTO client_extra_contacts (ClientId, OtherPhonesJson, OtherRefsJson) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE OtherPhonesJson = VALUES(OtherPhonesJson), OtherRefsJson = VALUES(OtherRefsJson)',
        [nextId, JSON.stringify(cleanPhones), JSON.stringify(cleanRefs)]
      )
    }

    const newClient = {
      id: String(nextId),
      name: name || '',
      relation: relation || '',
      address: address || '',
      phone: phone || '',
      extraPhone: cleanPhones.find((p) => p.phone)?.phone || '',
      otherPhones: cleanPhones,
      referenceName: referenceName || '',
      referencePhone: referencePhone || '',
      otherReferences: cleanRefs,
      fees: Number(fees || 0),
      date: date || '',
    }
    res.status(201).json(newClient)
  } catch (err) {
    console.error('Error creating client:', err)
    res.status(500).json({ error: 'Failed to create client' })
  }
})

router.put('/clients/:id', async (req, res) => {
  try {
    await ensureClientExtraTable()
    await ensureWaitingListFeeColumn()
    const numericId = parseInt(String(req.params.id).replace(/\D/g, ''), 10)
    if (!numericId) {
      return res.status(400).json({ error: 'Invalid client ID' })
    }
    const { name, relation, address, phone, referenceName, referencePhone, fees, date, otherPhones, otherReferences } = req.body
    await query(
      'UPDATE clientmaster SET ClientName = ?, So = ?, Address = ?, PhoneNo = ?, RefName = ?, RefPhNo = ?, ConFees = ?, ClientDate = ? WHERE ID = ?',
      [name || '', relation || '', address || '', phone || '', referenceName || '', referencePhone || '', Number(fees || 0), date || '', numericId]
    )

    const cleanPhones = Array.isArray(otherPhones) ? otherPhones.filter((p) => p && (p.name || p.phone)) : []
    const cleanRefs = Array.isArray(otherReferences) ? otherReferences.filter((r) => r && (r.name || r.phone)) : []
    await query(
      'INSERT INTO client_extra_contacts (ClientId, OtherPhonesJson, OtherRefsJson) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE OtherPhonesJson = VALUES(OtherPhonesJson), OtherRefsJson = VALUES(OtherRefsJson)',
      [numericId, JSON.stringify(cleanPhones), JSON.stringify(cleanRefs)]
    )

    res.json({
      id: String(numericId),
      name,
      relation,
      address,
      phone,
      extraPhone: cleanPhones.find((p) => p.phone)?.phone || '',
      otherPhones: cleanPhones,
      referenceName,
      referencePhone,
      otherReferences: cleanRefs,
      fees: Number(fees || 0),
      date,
    })
  } catch (err) {
    console.error('Error updating client:', err)
    res.status(500).json({ error: 'Failed to update client' })
  }
})

router.delete('/clients/:id', async (req, res) => {
  try {
    await ensureClientExtraTable()
    await ensureWaitingListFeeColumn()
    const numericId = parseInt(String(req.params.id).replace(/\D/g, ''), 10)
    if (!numericId) {
      return res.status(400).json({ error: 'Invalid client ID' })
    }
    await query('DELETE FROM client_extra_contacts WHERE ClientId = ?', [numericId])
    await query('DELETE FROM clientmaster WHERE ID = ?', [numericId])
    res.json({ success: true, id: String(numericId) })
  } catch (err) {
    console.error('Error deleting client:', err)
    res.status(500).json({ error: 'Failed to delete client' })
  }
})

// =====================================================================
// 2. CASE MASTER APIS
// =====================================================================
router.get('/cases', async (req, res) => {
  try {
    const sql = `
      SELECT c.*, cl.ClientName, cl.PhoneNo as ClientPhone,
        (SELECT NextDate FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextDate,
        (SELECT cn.For FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextFor,
        (SELECT cn.CourtName FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextCourt
      FROM casemaster c
      LEFT JOIN clientmaster cl ON c.ClientId = cl.ID
      ORDER BY c.ID DESC
    `
    const rows = await query(sql)
    const cases = rows.map((r) => ({
      id: String(r.ID),
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      phone: r.ClientPhone || '',
      caseNo: r.CaseNo || '',
      psCaseNo: r.PsCaseNo || '',
      courtName: r.CourtName || '',
      startDate: r.StartDate || '',
      ppName: r.PPName || '',
      psCaseDate: r.PsCaseDate || '',
      rackNo: r.RackNo || '',
      roomNo: r.RoomNo || '',
      underSection: r.Us || '',
      caseFor: r.For || '',
      lcName: r.LcName || '',
      versusName: r.VersusName || '',
      adAdvName: r.AdAdvName || '',
      caseDetails: r.CaseDetails || '',
      nextDate: r.NextDate || '',
      nextFor: r.NextFor || '',
      nextCourt: r.NextCourt || '',
    }))
    res.json(cases)
  } catch (err) {
    console.error('Error fetching cases:', err)
    res.status(500).json({ error: 'Failed to fetch cases' })
  }
})

router.post('/cases/bulk', async (req, res) => {
  try {
    const cases = req.body
    if (!Array.isArray(cases) || cases.length === 0) {
      return res.status(400).json({ error: 'Expected non-empty array of cases' })
    }

    let insertedCount = 0
    for (const c of cases) {
      const parsedClientId = c.clientId ? parseInt(String(c.clientId).replace(/\D/g, ''), 10) || null : null
      const result = await query(
        `INSERT INTO casemaster 
        (ClientId, CaseNo, PsCaseNo, CourtName, StartDate, PPName, PsCaseDate, RackNo, RoomNo, Us, \`For\`, LcName, VersusName, AdAdvName, CaseDetails) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          parsedClientId, c.caseNo || '', c.psCaseNo || '', c.courtName || '', c.startDate || '',
          c.ppName || '', c.psCaseDate || '', c.rackNo || '', c.roomNo || '', c.underSection || c.us || '',
          c.caseFor || c.for || c.purpose || '', c.lcName || c.lc || '', c.versusName || c.vsName || '', c.adAdvName || '', c.caseDetails || c.notes || ''
        ]
      )
      const caseId = result.insertId
      if (c.nextDate) {
        await query(
          `INSERT INTO casenext (CaseId, NextDate, \`For\`, CourtName, PPName) VALUES (?, ?, ?, ?, ?)`,
          [caseId, c.nextDate, c.nextFor || c.caseFor || c.purpose || '', c.courtName || '', c.ppName || '']
        )
      }
      insertedCount++
    }

    res.status(201).json({ success: true, count: insertedCount })
  } catch (err) {
    console.error('Bulk case import error:', err)
    res.status(500).json({ error: 'Failed to bulk import cases' })
  }
})

router.post('/cases', async (req, res) => {
  try {
    const {
      clientId, caseNo, psCaseNo, courtName, startDate, ppName, psCaseDate,
      rackNo, roomNo, underSection, caseFor, lcName, versusName, adAdvName,
      caseDetails, nextDate, nextFor
    } = req.body

    const parsedClientId = clientId ? parseInt(String(clientId).replace(/\D/g, ''), 10) || null : null

    const result = await query(
      `INSERT INTO casemaster 
      (ClientId, CaseNo, PsCaseNo, CourtName, StartDate, PPName, PsCaseDate, RackNo, RoomNo, Us, \`For\`, LcName, VersusName, AdAdvName, CaseDetails) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        parsedClientId, caseNo || '', psCaseNo || '', courtName || '', startDate || '',
        ppName || '', psCaseDate || '', rackNo || '', roomNo || '', underSection || '',
        caseFor || '', lcName || '', versusName || '', adAdvName || '', caseDetails || ''
      ]
    )

    const caseId = result.insertId

    // Insert initial next date in casenext if provided
    if (nextDate) {
      await query(
        `INSERT INTO casenext (CaseId, NextDate, \`For\`, CourtName, PPName) VALUES (?, ?, ?, ?, ?)`,
        [caseId, nextDate, nextFor || caseFor || '', courtName || '', ppName || '']
      )
    }

    res.status(201).json({
      id: String(caseId),
      clientId: parsedClientId ? String(parsedClientId) : '',
      caseNo,
      psCaseNo,
      courtName,
      startDate,
      ppName,
      psCaseDate,
      rackNo,
      roomNo,
      underSection,
      caseFor,
      lcName,
      versusName,
      adAdvName,
      caseDetails,
      nextDate: nextDate || '',
      nextFor: nextFor || '',
    })
  } catch (err) {
    console.error('Error creating case:', err)
    res.status(500).json({ error: 'Failed to create case' })
  }
})

router.put('/cases/:id', async (req, res) => {
  try {
    const { id } = req.params
    const [existing] = await query('SELECT * FROM casemaster WHERE ID = ?', [id])
    if (!existing) {
      return res.status(404).json({ error: 'Case not found' })
    }

    const clientIdVal = req.body.clientId !== undefined
      ? (req.body.clientId ? parseInt(String(req.body.clientId).replace(/\D/g, ''), 10) || null : null)
      : existing.ClientId

    const caseNoVal = req.body.caseNo !== undefined ? req.body.caseNo : existing.CaseNo
    const psCaseNoVal = req.body.psCaseNo !== undefined ? req.body.psCaseNo : (req.body.otherCaseNumber !== undefined ? req.body.otherCaseNumber : existing.PsCaseNo)
    const courtNameVal = req.body.courtName !== undefined ? req.body.courtName : existing.CourtName
    const startDateVal = req.body.startDate !== undefined ? req.body.startDate : existing.StartDate
    const ppNameVal = req.body.ppName !== undefined ? req.body.ppName : existing.PPName
    const psCaseDateVal = req.body.psCaseDate !== undefined ? req.body.psCaseDate : existing.PsCaseDate
    const rackNoVal = req.body.rackNo !== undefined ? req.body.rackNo : existing.RackNo
    const roomNoVal = req.body.roomNo !== undefined ? req.body.roomNo : existing.RoomNo
    const underSectionVal = req.body.underSection !== undefined ? req.body.underSection : (req.body.us !== undefined ? req.body.us : existing.Us)
    const forVal = req.body.caseFor !== undefined ? req.body.caseFor : (req.body.purpose !== undefined ? req.body.purpose : (req.body.for !== undefined ? req.body.for : existing.For))
    const lcNameVal = req.body.lcName !== undefined ? req.body.lcName : (req.body.lc !== undefined ? req.body.lc : existing.LcName)
    const versusNameVal = req.body.versusName !== undefined ? req.body.versusName : (req.body.vsName !== undefined ? req.body.vsName : existing.VersusName)
    const adAdvNameVal = req.body.adAdvName !== undefined ? req.body.adAdvName : existing.AdAdvName
    const caseDetailsVal = req.body.caseDetails !== undefined ? req.body.caseDetails : (req.body.notes !== undefined ? req.body.notes : existing.CaseDetails)

    await query(
      `UPDATE casemaster SET 
      ClientId = ?, CaseNo = ?, PsCaseNo = ?, CourtName = ?, StartDate = ?, PPName = ?, 
      PsCaseDate = ?, RackNo = ?, RoomNo = ?, Us = ?, \`For\` = ?, LcName = ?, 
      VersusName = ?, AdAdvName = ?, CaseDetails = ?
      WHERE ID = ?`,
      [
        clientIdVal, caseNoVal || '', psCaseNoVal || '', courtNameVal || '', startDateVal || '',
        ppNameVal || '', psCaseDateVal || '', rackNoVal || '', roomNoVal || '', underSectionVal || '',
        forVal || '', lcNameVal || '', versusNameVal || '', adAdvNameVal || '', caseDetailsVal || '',
        id
      ]
    )

    const nextDateVal = req.body.nextDate
    const nextForVal = req.body.nextFor || req.body.purpose || req.body.caseFor || req.body.for || forVal
    if (nextDateVal) {
      await query(
        `INSERT INTO casenext (CaseId, NextDate, \`For\`, CourtName, PPName) VALUES (?, ?, ?, ?, ?)`,
        [id, nextDateVal, nextForVal || '', courtNameVal || '', ppNameVal || '']
      )
    }

    res.json({
      id: String(id),
      clientId: clientIdVal ? String(clientIdVal) : '',
      caseNo: caseNoVal,
      psCaseNo: psCaseNoVal,
      courtName: courtNameVal,
      startDate: startDateVal,
      ppName: ppNameVal,
      psCaseDate: psCaseDateVal,
      rackNo: rackNoVal,
      roomNo: roomNoVal,
      underSection: underSectionVal,
      caseFor: forVal,
      lcName: lcNameVal,
      versusName: versusNameVal,
      adAdvName: adAdvNameVal,
      caseDetails: caseDetailsVal,
      nextDate: nextDateVal || '',
      nextFor: nextForVal || '',
    })
  } catch (err) {
    console.error('Error updating case:', err)
    res.status(500).json({ error: 'Failed to update case' })
  }
})

router.delete('/cases/:id', async (req, res) => {
  try {
    const { id } = req.params
    await query('DELETE FROM casenext WHERE CaseId = ?', [id])
    await query('DELETE FROM casemaster WHERE ID = ?', [id])
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting case:', err)
    res.status(500).json({ error: 'Failed to delete case' })
  }
})

// =====================================================================
// 3. CASE NEXT / REMINDERS APIS
// =====================================================================
router.get('/reminders', async (req, res) => {
  try {
    const sql = `
      SELECT cn.*, c.CaseNo, c.VersusName, cl.ClientName, cl.PhoneNo
      FROM casenext cn
      LEFT JOIN casemaster c ON cn.CaseId = c.ID
      LEFT JOIN clientmaster cl ON c.ClientId = cl.ID
      ORDER BY cn.NextDate ASC
    `
    const rows = await query(sql)
    const reminders = rows.map((r) => ({
      id: String(r.ID),
      caseId: r.CaseId ? String(r.CaseId) : '',
      caseNo: r.CaseNo || '',
      clientName: r.ClientName || '',
      phone: r.PhoneNo || '',
      nextDate: r.NextDate || '',
      hearingDate: r.NextDate || '',
      date: r.NextDate || '',
      for: r.For || '',
      stage: r.For || '',
      reasons: r.For || '',
      courtName: r.CourtName || '',
      ppName: r.PPName || '',
      otherAc: r.OtherAc || '',
      notes: r.OtherAc || '',
      status: 'Active',
    }))
    res.json(reminders)
  } catch (err) {
    console.error('Error fetching reminders:', err)
    res.status(500).json({ error: 'Failed to fetch reminders' })
  }
})

router.post('/reminders', async (req, res) => {
  try {
    const { caseId, caseNo, nextDate, hearingDate, date, stage, courtName, courtNo, ppName, otherAc, notes, reasons, clientName, phone } = req.body
    const dateVal = nextDate || hearingDate || date || ''
    const stageVal = req.body.for || stage || reasons || ''
    const courtVal = courtName || courtNo || ''
    const notesVal = otherAc || notes || ''
    let parsedCaseId = caseId ? parseInt(String(caseId).replace(/\D/g, ''), 10) || null : null

    // Try matching case by caseNo first if caseId is not directly passed
    if (!parsedCaseId && caseNo && String(caseNo).trim()) {
      const [byCaseNo] = await query(
        'SELECT ID FROM casemaster WHERE CaseNo LIKE ? LIMIT 1',
        [`%${String(caseNo).trim()}%`]
      )
      if (byCaseNo) parsedCaseId = byCaseNo.ID
    }

    // Fallback: match with client's active case by clientName
    if (!parsedCaseId && clientName) {
      const [matchedCase] = await query(
        `SELECT c.ID FROM casemaster c 
         LEFT JOIN clientmaster cl ON c.ClientId = cl.ID 
         WHERE cl.ClientName LIKE ? OR c.CaseNo LIKE ? LIMIT 1`,
        [`%${clientName.trim()}%`, `%${clientName.trim()}%`]
      )
      if (matchedCase) parsedCaseId = matchedCase.ID
    }

    const result = await query(
      `INSERT INTO casenext (CaseId, NextDate, \`For\`, CourtName, PPName, OtherAc) VALUES (?, ?, ?, ?, ?, ?)`,
      [parsedCaseId, dateVal, stageVal, courtVal, ppName || '', notesVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      caseId: parsedCaseId ? String(parsedCaseId) : '',
      caseNo: caseNo || '',
      clientName: clientName || '',
      phone: phone || '',
      nextDate: dateVal,
      hearingDate: dateVal,
      date: dateVal,
      for: stageVal,
      stage: stageVal,
      reasons: stageVal,
      courtName: courtVal,
      courtNo: courtVal,
      ppName: ppName || '',
      otherAc: notesVal,
      notes: notesVal,
      status: 'Active',
    })
  } catch (err) {
    console.error('Error saving reminder:', err)
    res.status(500).json({ error: 'Failed to save reminder' })
  }
})

router.put('/reminders/:id', async (req, res) => {
  try {
    const { id } = req.params
    const [existing] = await query('SELECT * FROM casenext WHERE ID = ?', [id])
    if (!existing) {
      return res.status(404).json({ error: 'Reminder not found' })
    }

    const dateVal = req.body.nextDate !== undefined ? req.body.nextDate : (req.body.hearingDate !== undefined ? req.body.hearingDate : (req.body.date !== undefined ? req.body.date : existing.NextDate))
    const stageVal = req.body.for !== undefined ? req.body.for : (req.body.stage !== undefined ? req.body.stage : (req.body.reasons !== undefined ? req.body.reasons : existing.For))
    const courtVal = req.body.courtName !== undefined ? req.body.courtName : (req.body.courtNo !== undefined ? req.body.courtNo : existing.CourtName)
    const ppVal = req.body.ppName !== undefined ? req.body.ppName : existing.PPName
    const notesVal = req.body.otherAc !== undefined ? req.body.otherAc : (req.body.notes !== undefined ? req.body.notes : existing.OtherAc)

    await query(
      'UPDATE casenext SET NextDate = ?, `For` = ?, CourtName = ?, PPName = ?, OtherAc = ? WHERE ID = ?',
      [dateVal || '', stageVal || '', courtVal || '', ppVal || '', notesVal || '', id]
    )

    res.json({
      id: String(id),
      caseId: existing.CaseId ? String(existing.CaseId) : '',
      caseNo: req.body.caseNo || '',
      clientName: req.body.clientName || '',
      phone: req.body.phone || '',
      nextDate: dateVal,
      hearingDate: dateVal,
      date: dateVal,
      for: stageVal,
      stage: stageVal,
      reasons: stageVal,
      courtName: courtVal,
      courtNo: courtVal,
      ppName: ppVal,
      otherAc: notesVal,
      notes: notesVal,
      status: 'Active',
    })
  } catch (err) {
    console.error('Error updating reminder:', err)
    res.status(500).json({ error: 'Failed to update reminder' })
  }
})

router.delete('/reminders/:id', async (req, res) => {
  try {
    const { id } = req.params
    const result = await query('DELETE FROM casenext WHERE ID = ?', [id])
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Reminder not found' })
    }
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting reminder:', err)
    res.status(500).json({ error: 'Failed to delete reminder' })
  }
})

// =====================================================================
// 4. BILLING APIS
// =====================================================================
router.get('/bills', async (req, res) => {
  try {
    const sql = `
      SELECT b.*, cl.ClientName
      FROM billing b
      LEFT JOIN clientmaster cl ON b.ClientId = cl.ID
      ORDER BY b.ID DESC
    `
    const rows = await query(sql)
    const bills = rows.map((r) => ({
      id: String(r.ID),
      billNumber: `BILL-${r.ID}`,
      billNo: String(r.ID),
      billDate: r.BillingDate ? String(r.BillingDate).split(' ')[0] : '',
      date: r.BillingDate || '',
      billingDate: r.BillingDate || '',
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      amount: Number(r.Amount || 0),
      totalAmount: Number(r.Amount || 0),
      totalBillAmount: Number(r.Amount || 0),
      contractAmount: Number(r.Amount || 0),
      particulars: r.Details || '',
      details: r.Details || '',
      description: r.Details || '',
    }))
    res.json(bills)
  } catch (err) {
    console.error('Error fetching bills:', err)
    res.status(500).json({ error: 'Failed to fetch bills' })
  }
})

router.post('/bills', async (req, res) => {
  try {
    const {
      clientId, date, billingDate, billDate,
      amount, totalAmount, totalBillAmount,
      particulars, details, description, remarks
    } = req.body
    const parsedClientId = clientId ? parseInt(String(clientId).replace(/\D/g, ''), 10) || null : null
    const dateVal = billDate || billingDate || date || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || totalAmount || totalBillAmount || 0)
    const detailsVal = particulars || details || description || remarks || ''

    const result = await query(
      'INSERT INTO billing (ClientId, BillingDate, Amount, Details) VALUES (?, ?, ?, ?)',
      [parsedClientId, dateVal, amountVal, detailsVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      billNumber: `BILL-${result.insertId}`,
      billNo: String(result.insertId),
      clientId: parsedClientId ? String(parsedClientId) : '',
      date: dateVal,
      billingDate: dateVal,
      billDate: dateVal,
      amount: amountVal,
      totalAmount: amountVal,
      totalBillAmount: amountVal,
      particulars: detailsVal,
      details: detailsVal,
      description: detailsVal,
    })
  } catch (err) {
    console.error('Error saving bill:', err)
    res.status(500).json({ error: 'Failed to save bill' })
  }
})

router.put('/bills/:id', async (req, res) => {
  try {
    const numericId = parseInt(String(req.params.id).replace(/\D/g, ''), 10)
    if (!numericId) {
      return res.status(400).json({ error: 'Invalid bill ID' })
    }

    const {
      clientId, date, billingDate, billDate,
      amount, totalAmount, totalBillAmount,
      particulars, details, description, remarks
    } = req.body

    const parsedClientId = clientId ? parseInt(String(clientId).replace(/\D/g, ''), 10) || null : null
    const dateVal = billDate || billingDate || date || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || totalAmount || totalBillAmount || 0)
    const detailsVal = particulars || details || description || remarks || ''

    await query(
      'UPDATE billing SET ClientId = ?, BillingDate = ?, Amount = ?, Details = ? WHERE ID = ?',
      [parsedClientId, dateVal, amountVal, detailsVal, numericId]
    )

    res.json({
      id: String(numericId),
      billNumber: `BILL-${numericId}`,
      clientId: parsedClientId ? String(parsedClientId) : '',
      date: dateVal,
      billingDate: dateVal,
      billDate: dateVal,
      amount: amountVal,
      totalAmount: amountVal,
      totalBillAmount: amountVal,
      particulars: detailsVal,
      details: detailsVal,
      description: detailsVal,
    })
  } catch (err) {
    console.error('Error updating bill:', err)
    res.status(500).json({ error: 'Failed to update bill' })
  }
})

router.delete('/bills/:id', async (req, res) => {
  try {
    const numericId = parseInt(String(req.params.id).replace(/\D/g, ''), 10)
    if (!numericId) {
      return res.status(400).json({ error: 'Invalid bill ID' })
    }
    await query('DELETE FROM billing WHERE ID = ?', [numericId])
    res.json({ success: true, id: String(numericId) })
  } catch (err) {
    console.error('Error deleting bill:', err)
    res.status(500).json({ error: 'Failed to delete bill' })
  }
})

// =====================================================================
// 5. PAYMENT APIS
// =====================================================================
router.get('/payments', async (req, res) => {
  try {
    const sql = `
      SELECT p.*, cl.ClientName
      FROM payment p
      LEFT JOIN clientmaster cl ON p.ClientId = cl.ID
      ORDER BY p.ID DESC
    `
    const rows = await query(sql)
    const payments = rows.map((r) => ({
      id: String(r.ID),
      receiptNo: `REC-${r.ID}`,
      receiptNumber: `REC-${r.ID}`,
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      date: r.PaymentDate ? String(r.PaymentDate).split(' ')[0] : '',
      paymentDate: r.PaymentDate ? String(r.PaymentDate).split(' ')[0] : '',
      amount: Number(r.Amount || 0),
      paidAmount: Number(r.Amount || 0),
      remarks: r.Details || '',
      details: r.Details || '',
      paymentMode: r.Details || 'Cash',
    }))
    res.json(payments)
  } catch (err) {
    console.error('Error fetching payments:', err)
    res.status(500).json({ error: 'Failed to fetch payments' })
  }
})

router.post('/payments', async (req, res) => {
  try {
    const { clientId, date, paymentDate, amount, paidAmount, remarks, details } = req.body
    const parsedClientId = clientId ? parseInt(String(clientId).replace(/\D/g, ''), 10) || null : null
    const dateVal = paymentDate || date || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || paidAmount || 0)
    const detailsVal = remarks || details || ''

    // Duplicate submission prevention: check for identical payment in the last 5 seconds
    if (parsedClientId && amountVal > 0) {
      const existing = await query(
        `SELECT ID, ClientId, PaymentDate, Amount, Details 
         FROM payment 
         WHERE ClientId = ? AND PaymentDate = ? AND Amount = ? 
           AND created_at >= NOW() - INTERVAL 5 SECOND
         ORDER BY ID DESC LIMIT 1`,
        [parsedClientId, dateVal, amountVal]
      )
      if (existing && existing.length > 0) {
        return res.status(200).json({
          id: String(existing[0].ID),
          clientId: parsedClientId ? String(parsedClientId) : '',
          date: dateVal,
          paymentDate: dateVal,
          amount: amountVal,
          paidAmount: amountVal,
          remarks: detailsVal,
          details: detailsVal,
          duplicatePrevented: true,
        })
      }
    }

    const result = await query(
      'INSERT INTO payment (ClientId, PaymentDate, Amount, Details) VALUES (?, ?, ?, ?)',
      [parsedClientId, dateVal, amountVal, detailsVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      clientId: parsedClientId ? String(parsedClientId) : '',
      date: dateVal,
      paymentDate: dateVal,
      amount: amountVal,
      paidAmount: amountVal,
      remarks: detailsVal,
      details: detailsVal,
    })
  } catch (err) {
    console.error('Error saving payment:', err)
    res.status(500).json({ error: 'Failed to save payment' })
  }
})

router.put('/payments/:id', async (req, res) => {
  try {
    const { id } = req.params
    const numericId = parseInt(String(id).replace(/\D/g, ''), 10) || id
    const { clientId, date, paymentDate, amount, paidAmount, remarks, details } = req.body

    const updates = []
    const params = []

    if (clientId !== undefined) {
      const parsedClientId = clientId ? parseInt(String(clientId).replace(/\D/g, ''), 10) || null : null
      updates.push('ClientId = ?')
      params.push(parsedClientId)
    }
    if (paymentDate !== undefined || date !== undefined) {
      updates.push('PaymentDate = ?')
      params.push(paymentDate || date)
    }
    if (amount !== undefined || paidAmount !== undefined) {
      updates.push('Amount = ?')
      params.push(Number(amount !== undefined ? amount : paidAmount))
    }
    if (details !== undefined || remarks !== undefined) {
      updates.push('Details = ?')
      params.push(details !== undefined ? details : remarks)
    }

    if (updates.length > 0) {
      params.push(numericId)
      await query(`UPDATE payment SET ${updates.join(', ')} WHERE ID = ?`, params)
    }

    res.json({ success: true, id: String(numericId) })
  } catch (err) {
    console.error('Error updating payment:', err)
    res.status(500).json({ error: 'Failed to update payment' })
  }
})

router.delete('/payments/:id', async (req, res) => {
  try {
    const { id } = req.params
    const numericId = parseInt(String(id).replace(/\D/g, ''), 10) || id
    await query('DELETE FROM payment WHERE ID = ?', [numericId])
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting payment:', err)
    res.status(500).json({ error: 'Failed to delete payment' })
  }
})

// =====================================================================
// 6. EXPENSE & EXPENSE HEAD APIS
// =====================================================================
router.get('/expense-heads', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM expenseheadmaster ORDER BY ExpenseHead ASC')
    const heads = rows.map((r) => ({
      id: String(r.ID),
      name: r.ExpenseHead || '',
      expenseHead: r.ExpenseHead || '',
    }))
    res.json(heads)
  } catch (err) {
    console.error('Error fetching expense heads:', err)
    res.status(500).json({ error: 'Failed to fetch expense heads' })
  }
})

router.post('/expense-heads', async (req, res) => {
  try {
    const { name, expenseHead } = req.body
    const headName = (name || expenseHead || '').trim()
    if (!headName) {
      return res.status(400).json({ error: 'Expense head name is required' })
    }
    const result = await query('INSERT INTO expenseheadmaster (ExpenseHead) VALUES (?)', [headName])
    res.status(201).json({
      id: String(result.insertId),
      name: headName,
      expenseHead: headName,
    })
  } catch (err) {
    console.error('Error saving expense head:', err)
    res.status(500).json({ error: 'Failed to save expense head' })
  }
})

router.put('/expense-heads/:id', async (req, res) => {
  try {
    const { id } = req.params
    const headName = (req.body.name || req.body.expenseHead || '').trim()
    if (!headName) {
      return res.status(400).json({ error: 'Expense head name is required' })
    }
    const result = await query('UPDATE expenseheadmaster SET ExpenseHead = ? WHERE ID = ?', [headName, id])
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense head not found' })
    }
    res.json({ id: String(id), name: headName, expenseHead: headName })
  } catch (err) {
    console.error('Error updating expense head:', err)
    res.status(500).json({ error: 'Failed to update expense head' })
  }
})

router.delete('/expense-heads/:id', async (req, res) => {
  try {
    const { id } = req.params
    const [used] = await query('SELECT COUNT(*) as count FROM expense WHERE ExpenseId = ?', [id])
    if (used && used.count > 0) {
      return res.status(400).json({ error: 'Cannot delete expense head linked to existing expenses' })
    }
    const result = await query('DELETE FROM expenseheadmaster WHERE ID = ?', [id])
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense head not found' })
    }
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting expense head:', err)
    res.status(500).json({ error: 'Failed to delete expense head' })
  }
})

router.get('/expenses', async (req, res) => {
  try {
    const sql = `
      SELECT e.*, ehm.ExpenseHead as HeadName
      FROM expense e
      LEFT JOIN expenseheadmaster ehm ON e.ExpenseId = ehm.ID
      ORDER BY e.ID DESC
    `
    const rows = await query(sql)
    const expenses = rows.map((r) => ({
      id: String(r.ID),
      headId: r.ExpenseId ? String(r.ExpenseId) : '',
      expenseId: r.ExpenseId ? String(r.ExpenseId) : '',
      headName: r.HeadName || '',
      paidTo: r.PaidTo || '',
      date: r.ExpenseDate || '',
      expenseDate: r.ExpenseDate || '',
      amount: Number(r.Amount || 0),
      remarks: r.Details || '',
      details: r.Details || '',
    }))
    res.json(expenses)
  } catch (err) {
    console.error('Error fetching expenses:', err)
    res.status(500).json({ error: 'Failed to fetch expenses' })
  }
})

router.post('/expenses', async (req, res) => {
  try {
    const { headId, expenseId, paidTo, date, expenseDate, amount, remarks, details } = req.body
    const parsedHeadId = (headId || expenseId) ? parseInt(String(headId || expenseId).replace(/\D/g, ''), 10) || null : null
    const dateVal = expenseDate || date || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || 0)
    const detailsVal = remarks || details || ''

    const result = await query(
      'INSERT INTO expense (ExpenseId, PaidTo, ExpenseDate, Amount, Details) VALUES (?, ?, ?, ?, ?)',
      [parsedHeadId, paidTo || '', dateVal, amountVal, detailsVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      headId: parsedHeadId ? String(parsedHeadId) : '',
      paidTo: paidTo || '',
      date: dateVal,
      amount: amountVal,
      remarks: detailsVal,
    })
  } catch (err) {
    console.error('Error saving expense:', err)
    res.status(500).json({ error: 'Failed to save expense' })
  }
})

router.put('/expenses/:id', async (req, res) => {
  try {
    const { id } = req.params
    const { headId, expenseId, paidTo, date, expenseDate, amount, remarks, details } = req.body
    const parsedHeadId = (headId || expenseId) ? parseInt(String(headId || expenseId).replace(/\D/g, ''), 10) || null : null
    const dateVal = expenseDate || date || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || 0)
    const detailsVal = remarks || details || ''

    const result = await query(
      'UPDATE expense SET ExpenseId = ?, PaidTo = ?, ExpenseDate = ?, Amount = ?, Details = ? WHERE ID = ?',
      [parsedHeadId, paidTo || '', dateVal, amountVal, detailsVal, id]
    )
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense not found' })
    }
    res.json({
      id: String(id),
      headId: parsedHeadId ? String(parsedHeadId) : '',
      paidTo: paidTo || '',
      date: dateVal,
      expenseDate: dateVal,
      amount: amountVal,
      remarks: detailsVal,
      details: detailsVal,
    })
  } catch (err) {
    console.error('Error updating expense:', err)
    res.status(500).json({ error: 'Failed to update expense' })
  }
})

router.delete('/expenses/:id', async (req, res) => {
  try {
    const { id } = req.params
    const result = await query('DELETE FROM expense WHERE ID = ?', [id])
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense not found' })
    }
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting expense:', err)
    res.status(500).json({ error: 'Failed to delete expense' })
  }
})

// =====================================================================
// 7. WAITING LIST & CONSULTATION QUEUE APIS (Chamber & TV Display)
// =====================================================================
// In-memory recall timestamp map for cross-device TV Display recall sync
const recallTimestamps = new Map()
let waitingListFeeColumnEnsured = false

async function ensureWaitingListFeeColumn() {
  if (waitingListFeeColumnEnsured) return
  try {
    await query('ALTER TABLE waitinglist ADD COLUMN ConsultancyFee DECIMAL(10,2) DEFAULT 0')
  } catch (err) {
    // Ignore ER_DUP_FIELDNAME when column already exists
    if (!String(err.message || '').includes('Duplicate column')) {
      console.warn('waitinglist ConsultancyFee check:', err.message)
    }
  }
  waitingListFeeColumnEnsured = true
}

router.get('/waiting-list', async (req, res) => {
  try {
    await ensureWaitingListFeeColumn()
    const { date } = req.query
    let rows
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
      rows = await query('SELECT * FROM waitinglist WHERE QueueDate = ? ORDER BY ID ASC', [String(date).trim()])
    } else {
      rows = await query('SELECT * FROM waitinglist ORDER BY ID ASC')
    }
    const list = rows.map((r) => {
      const fallbackDate = r.created_at ? String(r.created_at).split(' ')[0].split('T')[0] : ''
      const dateVal = r.QueueDate || fallbackDate
      const feeVal = Number(r.ConsultancyFee || 0)
      return {
        id: String(r.ID),
        name: r.Name || '',
        clientName: r.Name || '',
        status: r.Status === 1 ? 'In Consultation' : r.Status === 2 ? 'Completed' : 'Waiting',
        statusCode: r.Status,
        address: r.Address || '',
        purpose: r.Address || '',
        phone: r.PhoneNo || '',
        phoneNo: r.PhoneNo || '',
        mobile: r.PhoneNo || '',
        consultancyFee: feeVal,
        fee: feeVal,
        timeSlot: r.TimeSlot || '',
        consultancyType: r.ConsultancyType || 'Conference',
        date: dateVal,
        queueDate: dateVal,
        recalledAt: recallTimestamps.get(String(r.ID)) || null,
        createdAt: r.created_at,
      }
    })
    res.json(list)
  } catch (err) {
    console.error('Error fetching waiting list:', err)
    res.status(500).json({ error: 'Failed to fetch waiting list' })
  }
})

router.post('/waiting-list/:id/recall', (req, res) => {
  const { id } = req.params
  const ts = Date.now()
  recallTimestamps.set(String(id), ts)
  res.json({ success: true, id: String(id), recalledAt: ts })
})

router.post('/waiting-list', async (req, res) => {
  try {
    await ensureWaitingListFeeColumn()
    const { name, clientName, status, address, phoneNo, mobile, phone, consultancyFee, fee, amount, timeSlot, consultancyType, date, queueDate } = req.body
    const nameVal = (name || clientName || '').trim()
    const phoneVal = phoneNo || mobile || phone || ''
    const dateVal = queueDate || date || new Date().toISOString().split('T')[0]
    const typeVal = consultancyType || 'Conference'
    const statusVal = status === 'In Consultation' ? 1 : status === 'Completed' ? 2 : 0
    const feeVal = Number(consultancyFee ?? fee ?? amount ?? 0) || 0

    const result = await query(
      'INSERT INTO waitinglist (Name, Status, Address, PhoneNo, TimeSlot, ConsultancyType, QueueDate, ConsultancyFee) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [nameVal, statusVal, address || '', phoneVal, timeSlot || '', typeVal, dateVal, feeVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      name: nameVal,
      clientName: nameVal,
      status: statusVal === 1 ? 'In Consultation' : statusVal === 2 ? 'Completed' : 'Waiting',
      statusCode: statusVal,
      address: address || '',
      phone: phoneVal,
      phoneNo: phoneVal,
      mobile: phoneVal,
      consultancyFee: feeVal,
      fee: feeVal,
      timeSlot: timeSlot || '',
      consultancyType: typeVal,
      date: dateVal,
      queueDate: dateVal,
    })
  } catch (err) {
    console.error('Error creating waiting list entry:', err)
    res.status(500).json({ error: 'Failed to create waiting list entry' })
  }
})

router.put('/waiting-list/:id', async (req, res) => {
  try {
    await ensureWaitingListFeeColumn()
    const { id } = req.params
    const {
      name,
      clientName,
      status,
      address,
      phoneNo,
      mobile,
      phone,
      consultancyFee,
      fee,
      amount,
      timeSlot,
      consultancyType,
      date,
      queueDate,
    } = req.body

    const updates = []
    const params = []

    const nameVal = name !== undefined ? name : clientName
    if (nameVal !== undefined) {
      updates.push('Name = ?')
      params.push(String(nameVal).trim())
    }

    let statusVal
    if (status !== undefined) {
      statusVal = 0
      if (typeof status === 'number') {
        statusVal = status
      } else if (status === 'In Consultation') {
        statusVal = 1
      } else if (status === 'Completed') {
        statusVal = 2
      }
      updates.push('Status = ?')
      params.push(statusVal)
    }

    if (address !== undefined) {
      updates.push('Address = ?')
      params.push(address || '')
    }

    const phoneVal = phoneNo !== undefined ? phoneNo : (mobile !== undefined ? mobile : phone)
    if (phoneVal !== undefined) {
      updates.push('PhoneNo = ?')
      params.push(phoneVal || '')
    }

    const rawFee = consultancyFee !== undefined ? consultancyFee : (fee !== undefined ? fee : amount)
    if (rawFee !== undefined) {
      updates.push('ConsultancyFee = ?')
      params.push(Number(rawFee) || 0)
    }

    if (timeSlot !== undefined) {
      updates.push('TimeSlot = ?')
      params.push(timeSlot || '')
    }

    if (consultancyType !== undefined) {
      updates.push('ConsultancyType = ?')
      params.push(consultancyType || 'Conference')
    }

    const dateVal = queueDate !== undefined ? queueDate : date
    if (dateVal !== undefined) {
      updates.push('QueueDate = ?')
      params.push(dateVal || '')
    }

    if (updates.length > 0) {
      params.push(id)
      await query(`UPDATE waitinglist SET ${updates.join(', ')} WHERE ID = ?`, params)
    }

    res.json({ id, status, statusVal })
  } catch (err) {
    console.error('Error updating waiting list entry:', err)
    res.status(500).json({ error: 'Failed to update waiting list entry' })
  }
})

router.delete('/waiting-list/:id', async (req, res) => {
  try {
    const { id } = req.params
    await query('DELETE FROM waitinglist WHERE ID = ?', [id])
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting waiting list entry:', err)
    res.status(500).json({ error: 'Failed to delete waiting list entry' })
  }
})

// =====================================================================
// 8. ANNOUNCEMENTS APIS (Digital Signage / TV Display Feature)
// =====================================================================
router.get('/announcements', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM announcements WHERE IsActive = 1 ORDER BY Priority DESC, ID DESC')
    const announcements = rows.map((r) => ({
      id: String(r.ID),
      headline: r.Headline || '',
      text: r.Message || '',
      message: r.Message || '',
      tag: r.Category || 'Chamber Advisory',
      category: r.Category || 'Chamber Advisory',
      priority: r.Priority || 'Normal',
      date: r.NoticeDate || 'Today',
      noticeDate: r.NoticeDate || 'Today',
      isActive: Boolean(r.IsActive),
    }))
    res.json(announcements)
  } catch (err) {
    console.error('Error fetching announcements:', err)
    res.status(500).json({ error: 'Failed to fetch announcements' })
  }
})

router.post('/announcements', async (req, res) => {
  try {
    const { headline, text, message, tag, category, priority, date, noticeDate } = req.body
    const headVal = (headline || '').trim()
    const msgVal = (text || message || '').trim()
    const catVal = tag || category || 'Chamber Advisory'
    const prioVal = priority || 'Normal'
    const dateVal = noticeDate || date || new Date().toISOString().split('T')[0]

    const result = await query(
      'INSERT INTO announcements (Headline, Message, Category, Priority, NoticeDate, IsActive) VALUES (?, ?, ?, ?, ?, 1)',
      [headVal, msgVal, catVal, prioVal, dateVal]
    )

    res.status(201).json({
      id: String(result.insertId),
      headline: headVal,
      text: msgVal,
      message: msgVal,
      tag: catVal,
      category: catVal,
      priority: prioVal,
      date: dateVal,
      noticeDate: dateVal,
      isActive: true,
    })
  } catch (err) {
    console.error('Error saving announcement:', err)
    res.status(500).json({ error: 'Failed to save announcement' })
  }
})

router.delete('/announcements/:id', async (req, res) => {
  try {
    const { id } = req.params
    await query('DELETE FROM announcements WHERE ID = ?', [id])
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting announcement:', err)
    res.status(500).json({ error: 'Failed to delete announcement' })
  }
})

// =====================================================================
// 9. DIRECT CONSULTANCY FEES APIS (NO CASE ID)
// Pure chamber advice fees recorded directly in clientmaster & payment
// =====================================================================
router.get('/consultancy-fees', async (req, res) => {
  try {
    const rows = await query(`
      SELECT ID, ClientName, So, Address, PhoneNo, RefName, RefPhNo, ConFees, ClientDate, created_at
      FROM clientmaster
      WHERE ConFees > 0
      ORDER BY ID DESC
    `)
    const fees = rows.map((r) => ({
      id: `CF-${r.ID}`,
      dbId: r.ID,
      receiptNo: `REC-CF-${r.ID}`,
      clientName: r.ClientName || '',
      phone: r.PhoneNo || '',
      consultationDate: r.ClientDate || (r.created_at ? String(r.created_at).split(' ')[0].split('T')[0] : ''),
      amount: Number(r.ConFees || 0),
      paymentMode: r.RefName || 'Cash',
      remarks: r.Address || '',
      createdAt: r.created_at,
    }))
    res.json(fees)
  } catch (err) {
    console.error('Error fetching consultancy fees:', err)
    res.status(500).json({ error: 'Failed to fetch consultancy fees' })
  }
})

router.post('/consultancy-fees', async (req, res) => {
  try {
    const { clientName, phone, consultationDate, amount, paymentMode, remarks } = req.body
    const dateVal = consultationDate || new Date().toISOString().split('T')[0]
    const amountVal = Number(amount || 0)
    const modeVal = paymentMode || 'Cash'
    const remarksVal = remarks || ''

    // Duplicate check: Same clientName & amount within 5 seconds
    const [recent] = await query(
      `SELECT ID, ClientName, PhoneNo, ConFees, ClientDate 
       FROM clientmaster 
       WHERE ClientName = ? AND ConFees = ? 
         AND created_at >= NOW() - INTERVAL 5 SECOND
       ORDER BY ID DESC LIMIT 1`,
      [clientName, amountVal]
    )
    if (recent) {
      return res.status(200).json({
        id: `CF-${recent.ID}`,
        dbId: recent.ID,
        receiptNo: `REC-CF-${recent.ID}`,
        clientName,
        phone,
        consultationDate: dateVal,
        amount: amountVal,
        paymentMode: modeVal,
        remarks: remarksVal,
        duplicatePrevented: true,
      })
    }

    // Insert into clientmaster with ConFees
    const result = await query(
      `INSERT INTO clientmaster (ClientName, PhoneNo, ConFees, ClientDate, RefName, Address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [clientName, phone || '', amountVal, dateVal, modeVal, remarksVal]
    )
    const newDbId = result.insertId

    // Record in payment table for practice financials & collection reports
    await query(
      `INSERT INTO payment (ClientId, PaymentDate, Amount, Details)
       VALUES (?, ?, ?, ?)`,
      [newDbId, dateVal, amountVal, `Consultancy Fee (Direct Advice): ${remarksVal || modeVal}`]
    )

    res.status(201).json({
      id: `CF-${newDbId}`,
      dbId: newDbId,
      receiptNo: `REC-CF-${newDbId}`,
      clientName,
      phone,
      consultationDate: dateVal,
      amount: amountVal,
      paymentMode: modeVal,
      remarks: remarksVal,
    })
  } catch (err) {
    console.error('Error saving consultancy fee:', err)
    res.status(500).json({ error: 'Failed to save consultancy fee' })
  }
})

router.put('/consultancy-fees/:id', async (req, res) => {
  try {
    const { id } = req.params
    const dbId = parseInt(String(id).replace(/\D/g, ''), 10) || id
    const { clientName, phone, consultationDate, amount, paymentMode, remarks } = req.body

    const updates = []
    const params = []
    if (clientName !== undefined) { updates.push('ClientName = ?'); params.push(clientName) }
    if (phone !== undefined) { updates.push('PhoneNo = ?'); params.push(phone) }
    if (consultationDate !== undefined) { updates.push('ClientDate = ?'); params.push(consultationDate) }
    if (amount !== undefined) { updates.push('ConFees = ?'); params.push(Number(amount)) }
    if (paymentMode !== undefined) { updates.push('RefName = ?'); params.push(paymentMode) }
    if (remarks !== undefined) { updates.push('Address = ?'); params.push(remarks) }

    if (updates.length > 0) {
      params.push(dbId)
      await query(`UPDATE clientmaster SET ${updates.join(', ')} WHERE ID = ?`, params)

      // Synchronize payment record
      if (amount !== undefined || consultationDate !== undefined) {
        const payUpdates = []
        const payParams = []
        if (amount !== undefined) { payUpdates.push('Amount = ?'); payParams.push(Number(amount)) }
        if (consultationDate !== undefined) { payUpdates.push('PaymentDate = ?'); payParams.push(consultationDate) }
        payParams.push(dbId)
        await query(`UPDATE payment SET ${payUpdates.join(', ')} WHERE ClientId = ? AND Details LIKE 'Consultancy Fee%'`, payParams)
      }
    }

    res.json({ success: true, id: `CF-${dbId}`, dbId })
  } catch (err) {
    console.error('Error updating consultancy fee:', err)
    res.status(500).json({ error: 'Failed to update consultancy fee' })
  }
})

router.delete('/consultancy-fees/:id', async (req, res) => {
  try {
    const { id } = req.params
    const dbId = parseInt(String(id).replace(/\D/g, ''), 10) || id
    await query('UPDATE clientmaster SET ConFees = 0 WHERE ID = ?', [dbId])
    await query(`DELETE FROM payment WHERE ClientId = ? AND Details LIKE 'Consultancy Fee%'`, [dbId])
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting consultancy fee:', err)
    res.status(500).json({ error: 'Failed to delete consultancy fee' })
  }
})

// =====================================================================
// 10. EXTRA BRIEF FOR COURT TO OTHER ADVOCATE (EVIDENCE) APIS
// Seamless persistence with clientinformation logging and persistent storage
// =====================================================================
const EXTRA_BRIEFS_FILE = path.join(DATA_DIR, 'extra_briefs.json')

router.get('/extra-briefs', async (req, res) => {
  try {
    const briefs = readJsonFile(EXTRA_BRIEFS_FILE, [])
    res.json(briefs)
  } catch (err) {
    console.error('Error fetching extra briefs:', err)
    res.status(500).json({ error: 'Failed to fetch extra briefs' })
  }
})

router.post('/extra-briefs', async (req, res) => {
  try {
    const { clientName, hasIdNumber, idNumber, advocateLawClerk, courtName, caseNumber, date, evidenceDetails, remarks } = req.body
    const briefs = readJsonFile(EXTRA_BRIEFS_FILE, [])
    
    let maxNum = 8000
    briefs.forEach((b) => {
      const match = String(b.id).match(/\d+/)
      if (match) {
        const num = parseInt(match[0], 10)
        if (num > maxNum) maxNum = num
      }
    })
    const newId = `EB-${maxNum + 1}`

    const newBrief = {
      id: newId,
      clientName: (clientName || '').trim(),
      hasIdNumber: !!hasIdNumber,
      idNumber: hasIdNumber ? String(idNumber || '').trim() : '',
      advocateLawClerk: (advocateLawClerk || '').trim(),
      courtName: (courtName || '').trim(),
      caseNumber: (caseNumber || '').trim(),
      date: date || new Date().toISOString().split('T')[0],
      evidenceDetails: (evidenceDetails || '').trim(),
      remarks: (remarks || '').trim(),
      createdAt: new Date().toISOString(),
    }

    const updated = [newBrief, ...briefs]
    writeJsonFile(EXTRA_BRIEFS_FILE, updated)

    // Log to clientinformation table in MySQL
    try {
      const parsedClientId = newBrief.idNumber ? parseInt(String(newBrief.idNumber).replace(/\D/g, ''), 10) || null : null
      const note = `EXTRA_BRIEF: ${newBrief.advocateLawClerk} | ${newBrief.courtName} | ${newBrief.caseNumber} | ${newBrief.evidenceDetails} | ${newBrief.remarks}`.slice(0, 255)
      await query('INSERT INTO clientinformation (ClientId, CallDate, Details) VALUES (?, ?, ?)', [
        parsedClientId,
        newBrief.date,
        note
      ])
    } catch (logErr) {
      console.warn('Logging extra brief to clientinformation:', logErr.message)
    }

    res.status(201).json(newBrief)
  } catch (err) {
    console.error('Error saving extra brief:', err)
    res.status(500).json({ error: 'Failed to save extra brief' })
  }
})

router.put('/extra-briefs/:id', async (req, res) => {
  try {
    const { id } = req.params
    const briefs = readJsonFile(EXTRA_BRIEFS_FILE, [])
    const idx = briefs.findIndex((b) => String(b.id).toLowerCase() === String(id).toLowerCase())
    if (idx === -1) {
      return res.status(404).json({ error: `Extra brief ${id} not found` })
    }

    const updatedBrief = {
      ...briefs[idx],
      ...req.body,
      id,
      hasIdNumber: !!req.body.hasIdNumber,
      idNumber: req.body.hasIdNumber ? String(req.body.idNumber || '').trim() : '',
      updatedAt: new Date().toISOString(),
    }

    briefs[idx] = updatedBrief
    writeJsonFile(EXTRA_BRIEFS_FILE, briefs)
    res.json(updatedBrief)
  } catch (err) {
    console.error('Error updating extra brief:', err)
    res.status(500).json({ error: 'Failed to update extra brief' })
  }
})

router.delete('/extra-briefs/:id', async (req, res) => {
  try {
    const { id } = req.params
    const briefs = readJsonFile(EXTRA_BRIEFS_FILE, [])
    const filtered = briefs.filter((b) => String(b.id).toLowerCase() !== String(id).toLowerCase())
    writeJsonFile(EXTRA_BRIEFS_FILE, filtered)
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting extra brief:', err)
    res.status(500).json({ error: 'Failed to delete extra brief' })
  }
})

// =====================================================================
// 11. ID-WISE DOCUMENT UPLOAD SYSTEM APIS
// Secure filesystem storage with JSON metadata catalog & MySQL audit trail
// =====================================================================
const DOCUMENTS_FILE = path.join(DATA_DIR, 'documents.json')

router.get('/documents', async (req, res) => {
  try {
    const { filterId } = req.query
    const docs = readJsonFile(DOCUMENTS_FILE, [])
    if (!filterId) {
      return res.json(docs)
    }
    const f = String(filterId).toLowerCase()
    const filtered = docs.filter((d) =>
      String(d.associatedId || '').toLowerCase() === f ||
      String(d.idNumber || '').toLowerCase() === f
    )
    res.json(filtered)
  } catch (err) {
    console.error('Error fetching documents:', err)
    res.status(500).json({ error: 'Failed to fetch documents' })
  }
})

router.get('/documents/:id', async (req, res) => {
  try {
    const { id } = req.params
    const docs = readJsonFile(DOCUMENTS_FILE, [])
    const found = docs.find((d) => String(d.id).toLowerCase() === String(id).toLowerCase())
    if (!found) {
      return res.status(404).json({ error: `Document ${id} not found` })
    }

    // If fileData is not stored directly in JSON, read from disk if available
    let fileData = found.fileData || null
    if (!fileData && found.fileName) {
      const diskPath = path.join(UPLOADS_DOCS_DIR, found.fileName)
      if (fs.existsSync(diskPath)) {
        const buffer = fs.readFileSync(diskPath)
        const mime = found.fileType || 'application/octet-stream'
        fileData = `data:${mime};base64,${buffer.toString('base64')}`
      }
    }

    res.json({ ...found, fileData })
  } catch (err) {
    console.error('Error fetching document details:', err)
    res.status(500).json({ error: 'Failed to fetch document' })
  }
})

router.post('/documents', async (req, res) => {
  try {
    const { entityType, associatedId, idNumber, docName, docType, fileSize, fileType, fileData, remarks } = req.body
    const docs = readJsonFile(DOCUMENTS_FILE, [])

    let maxNum = 6000
    docs.forEach((d) => {
      const match = String(d.id).match(/\d+/)
      if (match) {
        const num = parseInt(match[0], 10)
        if (num > maxNum) maxNum = num
      }
    })
    const newId = `DOC-${maxNum + 1}`

    const now = new Date()
    const dateStr = `${now.toISOString().split('T')[0]} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

    // Save binary file to uploads directory if provided
    let savedFileName = null
    let downloadUrl = '#'
    if (fileData && typeof fileData === 'string' && fileData.startsWith('data:')) {
      try {
        const matches = fileData.match(/^data:([^;]+);base64,(.+)$/)
        if (matches) {
          const extension = (docName || '').split('.').pop() || 'bin'
          const safeName = `${newId}_${Date.now()}.${extension}`
          const diskPath = path.join(UPLOADS_DOCS_DIR, safeName)
          fs.writeFileSync(diskPath, Buffer.from(matches[2], 'base64'))
          savedFileName = safeName
          downloadUrl = `/uploads/documents/${safeName}`
        }
      } catch (fileErr) {
        console.warn('Saving file to disk:', fileErr.message)
      }
    }

    const docRecord = {
      id: newId,
      entityType: entityType || 'case',
      associatedId: associatedId || '',
      idNumber: idNumber || '',
      docName: docName || 'Untitled_Document',
      docType: docType || 'Court Document',
      fileSize: fileSize || 0,
      fileType: fileType || 'application/pdf',
      uploadDate: dateStr,
      remarks: remarks || '',
      fileName: savedFileName,
      downloadUrl: downloadUrl !== '#' ? downloadUrl : fileData || '#',
      fileData: fileData || null,
    }

    const updated = [docRecord, ...docs]
    writeJsonFile(DOCUMENTS_FILE, updated)

    // Log to clientinformation table in MySQL
    try {
      const parsedClientId = associatedId ? parseInt(String(associatedId).replace(/\D/g, ''), 10) || null : null
      const note = `DOC_UPLOAD: ${docRecord.docName} (${docRecord.docType})`.slice(0, 255)
      await query('INSERT INTO clientinformation (ClientId, CallDate, Details) VALUES (?, ?, ?)', [
        parsedClientId,
        dateStr.split(' ')[0],
        note
      ])
    } catch (logErr) {
      console.warn('Logging document upload to clientinformation:', logErr.message)
    }

    res.status(201).json(docRecord)
  } catch (err) {
    console.error('Error saving document:', err)
    res.status(500).json({ error: 'Failed to upload document' })
  }
})

router.delete('/documents/:id', async (req, res) => {
  try {
    const { id } = req.params
    const docs = readJsonFile(DOCUMENTS_FILE, [])
    const found = docs.find((d) => String(d.id).toLowerCase() === String(id).toLowerCase())
    if (found && found.fileName) {
      const diskPath = path.join(UPLOADS_DOCS_DIR, found.fileName)
      if (fs.existsSync(diskPath)) {
        try { fs.unlinkSync(diskPath) } catch (e) {}
      }
    }

    const filtered = docs.filter((d) => String(d.id).toLowerCase() !== String(id).toLowerCase())
    writeJsonFile(DOCUMENTS_FILE, filtered)
    res.json({ success: true, id })
  } catch (err) {
    console.error('Error deleting document:', err)
    res.status(500).json({ error: 'Failed to delete document' })
  }
})

// =====================================================================
// 12. COMPLETE SYSTEM DATA SYNC API
// Returns full database snapshot in a single fast call for UI initialization
// =====================================================================
router.get('/sync', async (req, res) => {
  try {
    await ensureClientExtraTable()
    await ensureWaitingListFeeColumn()
    const [clientsRaw, casesRaw, remindersRaw, billsRaw, paymentsRaw, headsRaw, expensesRaw, waitingRaw, announcementsRaw] = await Promise.all([
      query(`
        SELECT c.*, ex.OtherPhonesJson, ex.OtherRefsJson
        FROM clientmaster c
        LEFT JOIN client_extra_contacts ex ON ex.ClientId = c.ID
        ORDER BY c.ID DESC
      `),
      query(`
        SELECT c.*, cl.ClientName, cl.PhoneNo as ClientPhone,
          (SELECT NextDate FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextDate,
          (SELECT cn.For FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextFor,
          (SELECT cn.CourtName FROM casenext cn WHERE cn.CaseId = c.ID ORDER BY cn.ID DESC LIMIT 1) as NextCourt
        FROM casemaster c
        LEFT JOIN clientmaster cl ON c.ClientId = cl.ID
        ORDER BY c.ID DESC
      `),
      query(`
        SELECT cn.*, c.CaseNo, c.VersusName, cl.ClientName, cl.PhoneNo
        FROM casenext cn
        LEFT JOIN casemaster c ON cn.CaseId = c.ID
        LEFT JOIN clientmaster cl ON c.ClientId = cl.ID
        ORDER BY cn.ID DESC
        LIMIT 300
      `),
      query('SELECT b.*, cl.ClientName FROM billing b LEFT JOIN clientmaster cl ON b.ClientId = cl.ID ORDER BY b.ID DESC LIMIT 300'),
      query('SELECT p.*, cl.ClientName FROM payment p LEFT JOIN clientmaster cl ON p.ClientId = cl.ID ORDER BY p.ID DESC LIMIT 300'),
      query('SELECT * FROM expenseheadmaster ORDER BY ExpenseHead ASC'),
      query(`
        SELECT e.*, ehm.ExpenseHead as HeadName
        FROM expense e
        LEFT JOIN expenseheadmaster ehm ON e.ExpenseId = ehm.ID
        ORDER BY e.ID DESC
        LIMIT 300
      `),
      query('SELECT * FROM waitinglist ORDER BY ID ASC'),
      query('SELECT * FROM announcements WHERE IsActive = 1 ORDER BY Priority DESC, ID DESC')
    ])

    const clients = clientsRaw.map((r) => {
      const otherPhones = parseJsonArr(r.OtherPhonesJson)
      const otherReferences = parseJsonArr(r.OtherRefsJson)
      const firstOtherPhone = otherPhones.find((p) => p && p.phone)?.phone || ''
      return {
        id: String(r.ID),
        name: r.ClientName || '',
        relation: r.So || '',
        address: r.Address || '',
        phone: r.PhoneNo || '',
        extraPhone: firstOtherPhone,
        otherPhones,
        referenceName: r.RefName || '',
        referencePhone: r.RefPhNo || '',
        otherReferences,
        fees: Number(r.ConFees || 0),
        date: r.ClientDate || '',
        createdAt: r.created_at,
      }
    })

    const cases = casesRaw.map((r) => ({
      id: String(r.ID),
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      phone: r.ClientPhone || '',
      caseNo: r.CaseNo || '',
      psCaseNo: r.PsCaseNo || '',
      courtName: r.CourtName || '',
      startDate: r.StartDate || '',
      ppName: r.PPName || '',
      psCaseDate: r.PsCaseDate || '',
      rackNo: r.RackNo || '',
      roomNo: r.RoomNo || '',
      underSection: r.Us || '',
      caseFor: r.For || '',
      lcName: r.LcName || '',
      versusName: r.VersusName || '',
      adAdvName: r.AdAdvName || '',
      caseDetails: r.CaseDetails || '',
      nextDate: r.NextDate || '',
      nextFor: r.NextFor || '',
      nextCourt: r.NextCourt || '',
    }))

    const reminders = remindersRaw.map((r) => ({
      id: String(r.ID),
      caseId: r.CaseId ? String(r.CaseId) : '',
      caseNo: r.CaseNo || '',
      clientName: r.ClientName || '',
      phone: r.PhoneNo || '',
      nextDate: r.NextDate || '',
      hearingDate: r.NextDate || '',
      date: r.NextDate || '',
      for: r.For || '',
      stage: r.For || '',
      reasons: r.For || '',
      courtName: r.CourtName || '',
      ppName: r.PPName || '',
      otherAc: r.OtherAc || '',
      notes: r.OtherAc || '',
      status: 'Active',
    }))

    const bills = billsRaw.map((r) => ({
      id: String(r.ID),
      billNumber: `BILL-${r.ID}`,
      billNo: String(r.ID),
      billDate: r.BillingDate ? String(r.BillingDate).split(' ')[0] : '',
      date: r.BillingDate || '',
      billingDate: r.BillingDate || '',
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      amount: Number(r.Amount || 0),
      totalAmount: Number(r.Amount || 0),
      totalBillAmount: Number(r.Amount || 0),
      contractAmount: Number(r.Amount || 0),
      particulars: r.Details || '',
      details: r.Details || '',
      description: r.Details || '',
    }))

    const payments = paymentsRaw.map((r) => ({
      id: String(r.ID),
      receiptNo: `REC-${r.ID}`,
      receiptNumber: `REC-${r.ID}`,
      clientId: r.ClientId ? String(r.ClientId) : '',
      clientName: r.ClientName || '',
      date: r.PaymentDate ? String(r.PaymentDate).split(' ')[0] : '',
      paymentDate: r.PaymentDate ? String(r.PaymentDate).split(' ')[0] : '',
      amount: Number(r.Amount || 0),
      paidAmount: Number(r.Amount || 0),
      remarks: r.Details || '',
      details: r.Details || '',
      paymentMode: r.Details || 'Cash',
    }))

    const expenseHeads = headsRaw.map((r) => ({
      id: String(r.ID),
      name: r.ExpenseHead || '',
      expenseHead: r.ExpenseHead || '',
    }))

    const expenses = expensesRaw.map((r) => ({
      id: String(r.ID),
      headId: r.ExpenseId ? String(r.ExpenseId) : '',
      expenseId: r.ExpenseId ? String(r.ExpenseId) : '',
      headName: r.HeadName || '',
      paidTo: r.PaidTo || '',
      date: r.ExpenseDate || '',
      expenseDate: r.ExpenseDate || '',
      amount: Number(r.Amount || 0),
      remarks: r.Details || '',
      details: r.Details || '',
    }))

    const waitingList = waitingRaw.map((r) => {
      const feeVal = Number(r.ConsultancyFee || 0)
      return {
        id: String(r.ID),
        name: r.Name || '',
        clientName: r.Name || '',
        status: r.Status === 1 ? 'In Consultation' : r.Status === 2 ? 'Completed' : 'Waiting',
        statusCode: r.Status,
        address: r.Address || '',
        purpose: r.Address || '',
        phone: r.PhoneNo || '',
        phoneNo: r.PhoneNo || '',
        mobile: r.PhoneNo || '',
        consultancyFee: feeVal,
        fee: feeVal,
        timeSlot: r.TimeSlot || '',
        consultancyType: r.ConsultancyType || 'Conference',
        date: r.QueueDate || '',
        queueDate: r.QueueDate || '',
      }
    })

    const announcements = announcementsRaw.map((r) => ({
      id: String(r.ID),
      headline: r.Headline || '',
      text: r.Message || '',
      message: r.Message || '',
      tag: r.Category || 'Chamber Advisory',
      category: r.Category || 'Chamber Advisory',
      priority: r.Priority || 'Normal',
      date: r.NoticeDate || 'Today',
      noticeDate: r.NoticeDate || 'Today',
      isActive: Boolean(r.IsActive),
    }))

    const consultancyFees = clientsRaw
      .filter((r) => Number(r.ConFees || 0) > 0)
      .map((r) => ({
        id: `CF-${r.ID}`,
        dbId: r.ID,
        receiptNo: `REC-CF-${r.ID}`,
        clientName: r.ClientName || '',
        phone: r.PhoneNo || '',
        consultationDate: r.ClientDate || (r.created_at ? String(r.created_at).split(' ')[0].split('T')[0] : ''),
        amount: Number(r.ConFees || 0),
        paymentMode: r.RefName || 'Cash',
        remarks: r.Address || '',
        createdAt: r.created_at,
      }))

    const extraBriefs = readJsonFile(EXTRA_BRIEFS_FILE, [])
    const documents = readJsonFile(DOCUMENTS_FILE, [])

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      counts: {
        clients: clients.length,
        cases: cases.length,
        reminders: reminders.length,
        bills: bills.length,
        payments: payments.length,
        expenseHeads: expenseHeads.length,
        expenses: expenses.length,
        waitingList: waitingList.length,
        announcements: announcements.length,
        consultancyFees: consultancyFees.length,
        extraBriefs: extraBriefs.length,
        documents: documents.length,
      },
      data: {
        clients,
        cases,
        reminders,
        bills,
        payments,
        expenseHeads,
        expenses,
        waitingList,
        announcements,
        consultancyFees,
        extraBriefs,
        documents,
      }
    })
  } catch (err) {
    console.error('Sync Error:', err)
    res.status(500).json({ error: 'Failed to synchronize system data' })
  }
})

// =====================================================================
// 10. REAL-TIME PRACTICE OVERVIEW METRICS API
// Instant SQL aggregation directly from MySQL legalcase_db
// =====================================================================
router.get('/overview', async (req, res) => {
  try {
    const [clientRow] = await query('SELECT COUNT(*) as count, COALESCE(SUM(ConFees), 0) as totalConFees FROM clientmaster')
    const [caseRow] = await query('SELECT COUNT(*) as count FROM casemaster')
    const [billingRow] = await query('SELECT COALESCE(SUM(Amount), 0) as totalBilling FROM billing')
    const [paymentRow] = await query('SELECT COALESCE(SUM(Amount), 0) as totalPayment FROM payment')
    const [expenseRow] = await query('SELECT COALESCE(SUM(Amount), 0) as totalExpense FROM expense')

    res.json({
      success: true,
      data: {
        totalClients: Number(clientRow?.count || 0),
        totalCases: Number(caseRow?.count || 0),
        totalBilling: Number(billingRow?.totalBilling || 0),
        totalPayment: Number(paymentRow?.totalPayment || 0),
        totalExpense: Number(expenseRow?.totalExpense || 0),
        totalConsultancy: Number(clientRow?.totalConFees || 0),
      }
    })
  } catch (err) {
    console.error('Overview Error:', err)
    res.status(500).json({ error: 'Failed to fetch practice overview metrics' })
  }
})

// =====================================================================
// 11. ADVOCATE PROFILE & PASSWORD SETTINGS APIS (MySQL advocate_settings)
// =====================================================================
const DEFAULT_ADVOCATE_PROFILE = {
  name: 'ANUPAM MAITY (ADVOCATE)',
  chamber: 'Contai Court Chambers & Ramnagar Office',
  address: 'Talgachhari, PS-Ramnagar, Medinipur East, PIN-721441',
  phone: '9832104512',
  username: 'admin',
}

function hashPassword(plain) {
  return crypto.createHash('sha256').update(String(plain || '')).digest('hex')
}

async function ensureAdvocateSettings() {
  await query(`
    CREATE TABLE IF NOT EXISTS advocate_settings (
      ID INT PRIMARY KEY,
      Name VARCHAR(255) NOT NULL,
      Chamber VARCHAR(255) NOT NULL,
      Address TEXT NOT NULL,
      Phone VARCHAR(64) NOT NULL,
      Username VARCHAR(100) NOT NULL,
      PasswordHash VARCHAR(255) NOT NULL,
      UpdatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `)
  const rows = await query('SELECT * FROM advocate_settings WHERE ID = 1')
  if (!rows || rows.length === 0) {
    await query(
      'INSERT INTO advocate_settings (ID, Name, Chamber, Address, Phone, Username, PasswordHash) VALUES (1, ?, ?, ?, ?, ?, ?)',
      [
        DEFAULT_ADVOCATE_PROFILE.name,
        DEFAULT_ADVOCATE_PROFILE.chamber,
        DEFAULT_ADVOCATE_PROFILE.address,
        DEFAULT_ADVOCATE_PROFILE.phone,
        DEFAULT_ADVOCATE_PROFILE.username,
        hashPassword('admin123'),
      ]
    )
    return {
      ...DEFAULT_ADVOCATE_PROFILE,
      passwordHash: hashPassword('admin123'),
    }
  }
  const r = rows[0]
  return {
    name: r.Name || DEFAULT_ADVOCATE_PROFILE.name,
    chamber: r.Chamber || DEFAULT_ADVOCATE_PROFILE.chamber,
    address: r.Address || DEFAULT_ADVOCATE_PROFILE.address,
    phone: r.Phone || DEFAULT_ADVOCATE_PROFILE.phone,
    username: r.Username || DEFAULT_ADVOCATE_PROFILE.username,
    passwordHash: r.PasswordHash || hashPassword('admin123'),
  }
}

router.get('/advocate-profile', async (req, res) => {
  try {
    const profile = await ensureAdvocateSettings()
    res.json({
      name: profile.name,
      chamber: profile.chamber,
      address: profile.address,
      phone: profile.phone,
      username: profile.username,
    })
  } catch (err) {
    console.error('Error fetching advocate profile:', err)
    res.status(500).json({ error: 'Failed to fetch advocate profile' })
  }
})

router.put('/advocate-profile', async (req, res) => {
  try {
    const current = await ensureAdvocateSettings()
    const name = String(req.body?.name ?? current.name).trim()
    const chamber = String(req.body?.chamber ?? current.chamber).trim()
    const address = String(req.body?.address ?? current.address).trim()
    const phone = String(req.body?.phone ?? current.phone).trim()

    if (!name || !address || !phone) {
      return res.status(400).json({ error: 'Name, office address, and contact number are required' })
    }

    await query(
      'UPDATE advocate_settings SET Name = ?, Chamber = ?, Address = ?, Phone = ? WHERE ID = 1',
      [name, chamber, address, phone]
    )
    res.json({
      ok: true,
      profile: { name, chamber, address, phone, username: current.username },
    })
  } catch (err) {
    console.error('Error updating advocate profile:', err)
    res.status(500).json({ error: 'Failed to update advocate profile' })
  }
})

router.put('/advocate-password', async (req, res) => {
  try {
    const current = await ensureAdvocateSettings()
    const { currentPassword, newPassword } = req.body || {}
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' })
    }
    if (String(newPassword).length < 4) {
      return res.status(400).json({ error: 'New password must be at least 4 characters' })
    }
    if (hashPassword(currentPassword) !== current.passwordHash) {
      return res.status(401).json({ error: 'Current password is incorrect' })
    }
    await query('UPDATE advocate_settings SET PasswordHash = ? WHERE ID = 1', [
      hashPassword(newPassword),
    ])
    res.json({ ok: true, message: 'Password updated successfully' })
  } catch (err) {
    console.error('Error updating advocate password:', err)
    res.status(500).json({ error: 'Failed to update password' })
  }
})

router.post('/auth/login', async (req, res) => {
  try {
    const profile = await ensureAdvocateSettings()
    const { username, password } = req.body || {}
    if (
      String(username || '').trim() === profile.username &&
      hashPassword(password || '') === profile.passwordHash
    ) {
      return res.json({
        ok: true,
        user: { username: profile.username, name: profile.name },
      })
    }
    return res.status(401).json({ ok: false, message: 'Invalid username or password' })
  } catch (err) {
    console.error('Auth login error:', err)
    res.status(500).json({ ok: false, message: 'Authentication error' })
  }
})

module.exports = router
