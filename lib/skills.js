import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

function parseBoolean(value, fallback, field, file) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const normalized = String(value).trim().toLowerCase()
  if (['true', 'yes', 'on', '1'].includes(normalized)) return true
  if (['false', 'no', 'off', '0'].includes(normalized)) return false
  throw new Error(`${file}: ${field} must be a boolean`)
}

/**
 * Parse the YAML frontmatter of a bundled MathWorks skill file.
 *
 * The frontmatter is the block between the leading `---` line and the closing
 * `---`/`...` line; it is handed to the official `yaml` parser so plain
 * multi-line scalars, `>`/`|` block scalars, quoted scalars and inline
 * comments behave exactly like a full YAML implementation instead of a
 * hand-rolled subset. The Markdown body after the closing line is returned
 * verbatim, minus one leading blank line.
 */
export function parseSkillFile(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  if (lines[0] !== '---') throw new Error(`${file}: missing YAML frontmatter`)
  let end = 1
  while (end < lines.length && lines[end] !== '---' && lines[end] !== '...') end += 1
  if (end >= lines.length) throw new Error(`${file}: unterminated YAML frontmatter`)

  // The closing marker line means the last frontmatter line is terminated by a
  // line break; keep it so block scalars at the end of the frontmatter keep
  // their final line break exactly as written on disk.
  const frontmatter = `${lines.slice(1, end).join('\n')}\n`
  let fields
  try {
    fields = YAML.parse(frontmatter)
  } catch (error) {
    throw new Error(`${file}: invalid YAML frontmatter: ${error.message}`)
  }
  if (fields === null || fields === undefined) {
    fields = {}
  } else if (typeof fields !== 'object' || Array.isArray(fields)) {
    throw new Error(`${file}: YAML frontmatter must be a mapping`)
  }

  const content = lines.slice(end + 1).join('\n').replace(/^\r?\n/, '')
  return { fields, content }
}

/**
 * Load every bundled skill as a DSH runtime SkillRegistration.
 *
 * Runtime registrations outrank the same-named user skills, contain their
 * original Markdown body, and expose the bundle directory for relative
 * references/scripts/assets.
 */
export function loadBundledSkills(skillsDir) {
  if (!existsSync(skillsDir)) return []
  const skills = []
  const entries = readdirSync(skillsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    const directory = path.join(skillsDir, entry.name)
    const file = path.join(directory, 'SKILL.md')
    if (!existsSync(file)) throw new Error(`matlab-lazy-mcp: ${file} is missing`)
    const { fields, content } = parseSkillFile(file)
    const name = String(fields.name ?? entry.name)
    if (name !== entry.name) {
      throw new Error(`matlab-lazy-mcp: skill directory ${entry.name} declares name ${name}`)
    }
    const description = String(fields.description ?? '').trim()
    if (!description) throw new Error(`matlab-lazy-mcp: skill ${name} has no description`)
    const modelInvocable = parseBoolean(fields['disable-model-invocation'], false, 'disable-model-invocation', file)
    const userInvocable = parseBoolean(fields['user-invocable'], true, 'user-invocable', file)
    const whenToUse = fields.whenToUse ?? fields.when_to_use

    skills.push({
      name,
      description,
      ...(typeof whenToUse === 'string' && whenToUse.trim() !== '' ? { whenToUse: whenToUse.trim() } : {}),
      content,
      path: file,
      resourceBase: { kind: 'directory', path: directory },
      source: 'bundled',
      invocation: {
        modelInvocable: !modelInvocable,
        userInvocable,
      },
    })
  }
  return skills
}
