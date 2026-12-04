// Fetches the start.gg GraphQL schema via introspection and writes it as SDL
// to docs/startgg-schema.graphql. Run with: npm run schema
// Needs a start.gg API key in config.json ("start.gg" → "API key").
const fs = require('node:fs')
const path = require('node:path')
const { getIntrospectionQuery, buildClientSchema, printSchema } = require('graphql')

const ROOT = path.join(__dirname, '..')
const CONFIG = path.join(ROOT, 'config.json')
const OUT = path.join(ROOT, 'docs', 'startgg-schema.graphql')
const STARTGG_API = 'https://api.start.gg/gql/alpha'

const main = async () => {
    // Read config.json directly rather than through config.js, which also loads the OBS and Slippi watcher modules
    const apiKey = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))?.['start.gg']?.['API key']
    if (!apiKey) {
        throw new Error(`no start.gg API key set in ${CONFIG} ("start.gg" → "API key")`)
    }

    const response = await fetch(STARTGG_API, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: getIntrospectionQuery({ descriptions: true }) }),
        signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) {
        throw new Error(`start.gg returned HTTP ${response.status} ${response.statusText} - ${(await response.text()).slice(0, 300)}`)
    }
    const result = await response.json()
    if (result.errors || !result.data) {
        throw new Error(JSON.stringify(result.errors || result, null, 2))
    }

    const sdl = printSchema(buildClientSchema(result.data))
    fs.mkdirSync(path.dirname(OUT), { recursive: true })
    fs.writeFileSync(OUT, `# start.gg GraphQL schema, fetched ${new Date().toISOString().split('T')[0]} via introspection (npm run schema)\n\n${sdl}\n`, { encoding: 'utf8' })
    console.log(`Wrote ${OUT} (${(Buffer.byteLength(sdl) / 1024).toFixed(1)} KB)`)
}

main().catch((e) => {
    console.error(`Failed to fetch the start.gg schema - ${e.message}`)
    process.exit(1)
})
