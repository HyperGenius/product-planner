// 撮った画像の置き場所の読み書き・片付けと、ビューアの生成（Issue #831）
//
// <root>/index.html                                ビューア（毎回作り直す）
// <root>/<Issue番号>/.ui-shots.json                このツールが作ったフォルダの印・最後に撮った日時
// <root>/<Issue番号>/<before|after>/<画面>/*.png   画像
// <root>/<Issue番号>/<before|after>/<画面>/meta.json

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const RETENTION_DAYS = 14
export const PHASES = ["before", "after"]
const MARKER = ".ui-shots.json"
const TEMPLATE = path.join(import.meta.dirname, "viewer.html")

export function shotsRoot() {
  return process.env.UI_SHOTS_DIR || path.join(os.homedir(), "Pictures", "product-planner-shots")
}

/** フォルダ名に使うので、番号か英数字の短い名前だけを受け付ける */
export function isValidIssue(value) {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value ?? "")
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

export function screenDir(root, issue, phase, screen) {
  return path.join(root, issue, phase, screen)
}

export function hasShots(root, issue, phase, screen) {
  return fs.existsSync(path.join(screenDir(root, issue, phase, screen), "meta.json"))
}

/** 撮り終えた画面のフォルダ（一時フォルダ）を、前の画像と入れ替える */
export function saveScreen(root, { issue, title, phase, screen, stagedDir, meta, now = new Date() }) {
  const dest = screenDir(root, issue, phase, screen)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.rmSync(dest, { recursive: true, force: true })
  fs.cpSync(stagedDir, dest, { recursive: true })
  fs.writeFileSync(path.join(dest, "meta.json"), JSON.stringify(meta, null, 2))
  const marker = path.join(root, issue, MARKER)
  fs.writeFileSync(
    marker,
    JSON.stringify({ title: title ?? readJson(marker)?.title ?? null, lastShotAt: now.toISOString() }),
  )
  return dest
}

function markedIssues(root) {
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ issue: entry.name, marker: readJson(path.join(root, entry.name, MARKER)) }))
    .filter(({ marker }) => !Number.isNaN(Date.parse(marker?.lastShotAt)))
}

/**
 * 最後の撮影から RETENTION_DAYS 日たった Issue の画像を消す。
 * 印のあるフォルダの before / after だけを消し、人が置いたファイルがあればフォルダごと残す
 */
export function prune(root, now = new Date()) {
  const limit = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000
  const removed = []
  for (const { issue, marker } of markedIssues(root)) {
    if (Date.parse(marker.lastShotAt) >= limit) continue
    const dir = path.join(root, issue)
    for (const phase of PHASES) fs.rmSync(path.join(dir, phase), { recursive: true, force: true })
    fs.rmSync(path.join(dir, MARKER))
    if (fs.readdirSync(dir).every((name) => name === ".DS_Store")) {
      fs.rmSync(dir, { recursive: true })
    }
    removed.push(issue)
  }
  return removed
}

/** ビューアに渡すデータ。新しく撮った Issue から並べる */
export function collect(root) {
  return markedIssues(root)
    .map(({ issue, marker }) => {
      const screens = new Map()
      for (const phase of PHASES) {
        const dir = path.join(root, issue, phase)
        if (!fs.existsSync(dir)) continue
        for (const screen of fs.readdirSync(dir).sort()) {
          const meta = readJson(path.join(dir, screen, "meta.json"))
          if (!meta) continue
          if (!screens.has(screen)) screens.set(screen, { id: screen })
          const base = [issue, phase, screen].map(encodeURIComponent).join("/")
          screens.get(screen)[phase] = { ...meta, base }
        }
      }
      return { issue, title: marker.title, lastShotAt: marker.lastShotAt, screens: [...screens.values()] }
    })
    .filter(({ screens }) => screens.length > 0)
    .sort((a, b) => b.lastShotAt.localeCompare(a.lastShotAt))
}

export function writeViewer(root) {
  // "<" を逃がし、Issue の題名に </script> があっても壊れないようにする
  const data = JSON.stringify(collect(root)).replaceAll("<", "\\u003c")
  const file = path.join(root, "index.html")
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(file, fs.readFileSync(TEMPLATE, "utf8").replace("__DATA__", () => data))
  return file
}
