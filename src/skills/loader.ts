import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

export interface ParsedSkillFile {
  fields: Record<string, unknown>
  content: string
}

export interface SkillRegistration {
  name: string
  description: string
  whenToUse?: string
  content: string
  path: string
  resourceBase: { kind: 'directory'; path: string }
  source: 'bundled'
  invocation: {
    modelInvocable: boolean
    userInvocable: boolean
  }
}

function parseBoolean(value: unknown, fallback: boolean, field: string, file: string): boolean {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const normalized = String(value).trim().toLowerCase()
  if (['true', 'yes', 'on', '1'].includes(normalized)) return true
  if (['false', 'no', 'off', '0'].includes(normalized)) return false
  throw new Error(`${file}: ${field} must be a boolean`)
}

/**
 * Parse the YAML frontmatter of a bundled MathWorks skill file.
 */
export function parseSkillFile(file: string): ParsedSkillFile {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') throw new Error(`${file}: missing YAML frontmatter`)
  let end = 1
  while (end < lines.length && lines[end]?.trim() !== '---' && lines[end]?.trim() !== '...') end += 1
  if (end >= lines.length) throw new Error(`${file}: unterminated YAML frontmatter`)

  const frontmatter = `${lines.slice(1, end).join('\n')}\n`
  let parsed: unknown
  try {
    parsed = YAML.parse(frontmatter)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${file}: invalid YAML frontmatter: ${message}`)
  }

  let fields: Record<string, unknown>
  if (parsed === null || parsed === undefined) {
    fields = {}
  } else if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file}: YAML frontmatter must be a mapping`)
  } else {
    fields = parsed as Record<string, unknown>
  }

  const content = lines.slice(end + 1).join('\n').replace(/^\r?\n/, '')
  return { fields, content }
}

/**
 * Load every bundled skill as a DSH runtime SkillRegistration.
 */
export function loadBundledSkills(skillsDir: string): SkillRegistration[] {
  if (!existsSync(skillsDir)) return []
  const skills: SkillRegistration[] = []
  const seenNames = new Set<string>()
  const entries = readdirSync(skillsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    const directory = path.join(skillsDir, entry.name)
    const file = path.join(directory, 'SKILL.md')
    if (!existsSync(file)) throw new Error(`matlab-lazy-mcp: ${file} is missing`)
    const { fields, content } = parseSkillFile(file)
    let name: string
    if (fields.name === undefined || fields.name === null) {
      name = entry.name
    } else if (typeof fields.name === 'string' && fields.name.trim() !== '') {
      name = fields.name.trim()
    } else {
      throw new Error(`matlab-lazy-mcp: skill directory ${entry.name} declares invalid name`)
    }
    if (name !== entry.name) {
      throw new Error(`matlab-lazy-mcp: skill directory ${entry.name} declares name ${name}`)
    }
    if (seenNames.has(name)) {
      throw new Error(`matlab-lazy-mcp: duplicate skill name ${name}`)
    }
    seenNames.add(name)
    const description = String(fields.description ?? '').trim()
    if (!description) throw new Error(`matlab-lazy-mcp: skill ${name} has no description`)
    const disableModelInvocation = parseBoolean(
      fields['disable-model-invocation'],
      false,
      'disable-model-invocation',
      file,
    )
    const userInvocable = parseBoolean(
      fields['user-invocable'],
      true,
      'user-invocable',
      file,
    )
    const whenToUse = fields.whenToUse ?? fields.when_to_use

    skills.push({
      name,
      description,
      ...(typeof whenToUse === 'string' && whenToUse.trim() !== ''
        ? { whenToUse: whenToUse.trim() }
        : {}),
      content,
      path: file,
      resourceBase: { kind: 'directory', path: directory },
      source: 'bundled',
      invocation: {
        modelInvocable: !disableModelInvocation,
        userInvocable,
      },
    })
  }
  return skills
}
