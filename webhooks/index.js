const http = require('http')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')
const { spawn } = require('child_process')
const request = require('request-promise')
const vuepress = require('vuepress')

const ROOT_DIR = path.resolve(__dirname, '..')
const CONFIG_PATH = path.join(__dirname, 'config.json')
const MAX_BODY_BYTES = 1024 * 1024
const GIT_TIMEOUT_MS = 60 * 1000
const CLOUDFLARE_TIMEOUT_MS = 15 * 1000

let isDeploying = false

let config
try {
    config = require(CONFIG_PATH)
} catch (error) {
    console.error('Unable to load webhooks/config.json:', error.message)
    process.exit(1)
}

const { port, secret, sites, cf_email, cf_key, cf_zone_id } = config

if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    console.error('Invalid or missing webhook port in config.json')
    process.exit(1)
}
if (typeof secret !== 'string' || secret.length < 32) {
    console.error('A webhook secret of at least 32 characters is required in config.json')
    process.exit(1)
}
if (!sites || typeof sites !== 'object' || Array.isArray(sites)) {
    console.error('The "sites" object is required in config.json')
    process.exit(1)
}

function send(res, statusCode, message) {
    if (res.headersSent || res.destroyed) return
    res.writeHead(statusCode, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
    })
    res.end(message)
}

function verifySignature(rawBody, signatureHeader) {
    if (typeof signatureHeader !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader)) {
        return false
    }

    const supplied = Buffer.from(signatureHeader.slice('sha256='.length), 'hex')
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest()

    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)
}

function collectTargets(payload) {
    if (!payload || !Array.isArray(payload.commits)) {
        throw new Error('Invalid push payload: "commits" must be an array')
    }

    const targets = new Set()
    for (const commit of payload.commits) {
        if (!commit || typeof commit !== 'object') {
            throw new Error('Invalid push payload: malformed commit')
        }

        for (const field of ['added', 'removed', 'modified']) {
            const changes = commit[field] === undefined ? [] : commit[field]
            if (!Array.isArray(changes)) {
                throw new Error(`Invalid push payload: commit.${field} must be an array`)
            }

            for (const change of changes) {
                if (typeof change !== 'string') continue
                const separator = change.indexOf('/')
                if (separator <= 0) continue

                const target = change.slice(0, separator)
                if (Object.prototype.hasOwnProperty.call(sites, target)) {
                    targets.add(target)
                }
            }
        }
    }

    return targets
}

function collectFiles(directory, files = []) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            collectFiles(fullPath, files)
        } else if (entry.isFile()) {
            files.push(fullPath)
        }
    }
    return files
}

function collectUrls(target, outputDirectory) {
    const domain = sites[target]
    if (typeof domain !== 'string' || !domain.trim()) {
        throw new Error(`Missing domain for configured site "${target}"`)
    }

    const baseUrl = new URL(`https://${domain.replace(/^https?:\/\//i, '')}/`)
    if (baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
        throw new Error(`Invalid domain configured for site "${target}"`)
    }

    const urls = new Set()
    for (const file of collectFiles(outputDirectory)) {
        const relativePath = path.relative(outputDirectory, file).split(path.sep).join('/')
        urls.add(new URL(relativePath.split('/').map(encodeURIComponent).join('/'), baseUrl).toString())
    }
    return urls
}

function runGitPull() {
    return new Promise((resolve, reject) => {
        const child = spawn('git', ['pull', '--ff-only'], {
            cwd: ROOT_DIR,
            stdio: ['ignore', 'pipe', 'pipe']
        })

        let stdout = ''
        let stderr = ''
        let settled = false

        const finish = (error) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            if (error) reject(error)
            else resolve({ stdout, stderr })
        }

        const timeout = setTimeout(() => {
            child.kill('SIGTERM')
            finish(new Error('git pull timed out'))
        }, GIT_TIMEOUT_MS)

        child.stdout.on('data', chunk => {
            stdout += chunk.toString()
            if (stdout.length > 16000) stdout = stdout.slice(-16000)
        })
        child.stderr.on('data', chunk => {
            stderr += chunk.toString()
            if (stderr.length > 16000) stderr = stderr.slice(-16000)
        })
        child.on('error', error => finish(error))
        child.on('close', code => {
            if (code === 0) finish()
            else finish(new Error(`git pull failed with exit code ${code}: ${stderr.slice(-2000)}`))
        })
    })
}

async function buildVuePress(sourceDirectory) {
    const app = vuepress.createApp({ sourceDir: sourceDirectory })
    await app.process()
    await app.build()
}

async function purgeCloudflareCache(urls) {
    if (urls.length === 0) return
    if (!cf_email || !cf_key || !cf_zone_id) {
        throw new Error('Cloudflare credentials are missing from config.json')
    }

    for (let index = 0; index < urls.length; index += 30) {
        const files = urls.slice(index, index + 30)
        const result = await request({
            url: `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cf_zone_id)}/purge_cache`,
            method: 'POST',
            body: { files },
            json: true,
            timeout: CLOUDFLARE_TIMEOUT_MS,
            headers: {
                'X-Auth-Email': cf_email,
                'X-Auth-Key': cf_key
            }
        })

        if (!result || result.success !== true) {
            throw new Error('Cloudflare rejected a cache purge request')
        }
    }
}

async function deploy(targets) {
    const gitResult = await runGitPull()
    if (gitResult.stdout.trim()) console.log(gitResult.stdout.trim())
    if (gitResult.stderr.trim()) console.log(gitResult.stderr.trim())

    for (const target of targets) {
        const sourceDirectory = path.resolve(ROOT_DIR, target)
        const relative = path.relative(ROOT_DIR, sourceDirectory)
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new Error(`Unsafe site directory configured for "${target}"`)
        }

        console.log(`Building site: ${target}`)
        await buildVuePress(sourceDirectory)

        const outputDirectory = path.join(sourceDirectory, '.vuepress', 'dist')
        if (!fs.existsSync(outputDirectory) || !fs.statSync(outputDirectory).isDirectory()) {
            throw new Error(`Build output directory not found for "${target}"`)
        }

        const urls = Array.from(collectUrls(target, outputDirectory))
        console.log(`Purging ${urls.length} Cloudflare URLs for ${target}`)
        await purgeCloudflareCache(urls)
    }
}

const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
        send(res, 405, 'Method Not Allowed')
        return
    }

    const chunks = []
    let bodyBytes = 0
    let tooLarge = false

    req.on('error', error => {
        console.error('Webhook request error:', error.message)
        send(res, 400, 'Bad Request')
    })

    req.on('data', chunk => {
        bodyBytes += chunk.length
        if (bodyBytes > MAX_BODY_BYTES) {
            tooLarge = true
            return
        }
        if (!tooLarge) chunks.push(chunk)
    })

    req.on('end', async () => {
        if (tooLarge) {
            send(res, 413, 'Payload Too Large')
            return
        }

        const rawBody = Buffer.concat(chunks)
        if (!verifySignature(rawBody, req.headers['x-hub-signature-256'])) {
            send(res, 401, 'Invalid webhook signature')
            return
        }

        const event = req.headers['x-github-event']
        if (event && event !== 'push') {
            send(res, 202, `Ignoring GitHub event: ${event}`)
            return
        }

        let payload
        try {
            payload = JSON.parse(rawBody.toString('utf8'))
        } catch (error) {
            send(res, 400, 'Invalid JSON payload')
            return
        }

        let targets
        try {
            targets = collectTargets(payload)
        } catch (error) {
            send(res, 400, error.message)
            return
        }

        if (targets.size === 0) {
            send(res, 202, 'No configured site changes to deploy')
            return
        }

        if (isDeploying) {
            send(res, 409, 'A deployment is already in progress')
            return
        }

        isDeploying = true
        try {
            await deploy(targets)
            send(res, 200, 'Deployment and cache purge completed')
        } catch (error) {
            console.error('Deployment failed:', error.message)
            send(res, 500, 'Deployment failed; inspect server logs')
        } finally {
            isDeploying = false
        }
    })
})

server.setTimeout(15000)
server.listen(Number(port), () => {
    console.log(`Webhook server listening on port ${Number(port)}`)
})
