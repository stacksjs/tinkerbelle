#!/usr/bin/env bun
/**
 * Makes the installers for a desktop build that was compiled on another
 * machine: `bun bin/package-desktop.ts <folder with craft-package.json>`.
 *
 * Bun/Home compiles the Windows app on any machine, but the MSI needs WiX, which
 * only runs on Windows. The build writes `craft-package.json` beside the
 * executables with paths relative to itself, so the folder can be carried to
 * a Windows machine and packaged there without the project around it.
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { packageApp } from 'craft-native'

const directory = resolve(process.argv[2] ?? '.')
const configPath = join(directory, 'craft-package.json')
if (!existsSync(configPath)) {
  console.error(`craft-package.json not found in ${directory}`)
  process.exit(1)
}

let config: Record<string, any>
try {
  config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>
}
catch (error) {
  console.error(`Could not parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

process.chdir(directory)

// The file names paths relative to itself. They are made whole here, because the
// tools that make an installer run in a folder of their own: a relative output
// path would put the MSI there, where it is thrown away with the rest.
const whole = (value: unknown): unknown => typeof value === 'string' && value.length > 0 && !isAbsolute(value) ? resolve(directory, value) : value
for (const key of ['binaryPath', 'iconPath', 'outDir'])
  config[key] = whole(config[key])
for (const platform of ['windows', 'linux', 'macos']) {
  const section = config[platform]
  if (!section || typeof section !== 'object')
    continue
  if (Array.isArray(section.additionalFiles))
    section.additionalFiles = section.additionalFiles.map(whole)
  for (const key of ['icon', 'installerIcon', 'license', 'entitlements', 'dmgBackground']) {
    if (typeof section[key] === 'string')
      section[key] = whole(section[key])
  }
}

let failed = false
const outDir = typeof config.outDir === 'string' && config.outDir ? config.outDir : join(directory, 'packages')
const targetArch = typeof config.arch === 'string' && config.arch ? config.arch : process.arch
const baseName = config.name && config.version
  ? `${String(config.name).replace(/[^\w.-]+/g, '-')}-${config.version}-${process.platform}-${targetArch}`
  : ''

try {
  for (const result of await packageApp(config as never)) {
    if (result.success && result.outputPath && existsSync(result.outputPath)) {
      let finalPath = result.outputPath
      if (baseName && process.platform === 'win32') {
        const ext = result.outputPath.slice(result.outputPath.lastIndexOf('.')).toLowerCase()
        if (ext === '.msi' || ext === '.exe') {
          const normalized = join(outDir, `${baseName}${ext}`)
          if (resolve(result.outputPath) !== resolve(normalized)) {
            copyFileSync(result.outputPath, normalized)
            rmSync(result.outputPath, { force: true })
            finalPath = normalized
          }
        }
      }
      console.log(`${result.format}: ${finalPath}`)
    }
    else if (result.success) {
      // Reported as made, and not where it was said to be: that is a failure, whatever the tool's exit code was.
      failed = true
      console.error(`${result.format}: reported at ${result.outputPath}, but nothing is there`)
    }
    else {
      failed = true
      console.error(`${result.format} failed: ${result.error}`)
    }
  }
  if (existsSync(outDir)) {
    for (const file of readdirSync(outDir)) {
      if (file.endsWith('.wixpdb'))
        rmSync(join(outDir, file), { force: true })
    }
  }
}
catch (error) {
  failed = true
  console.error(`Packaging failed: ${error instanceof Error ? error.message : String(error)}`)
}
process.exit(failed ? 1 : 0)
