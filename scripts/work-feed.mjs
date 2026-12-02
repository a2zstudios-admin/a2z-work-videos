// «شغلنا» runner. GitHub Actions runs this on a schedule (.github/workflows/work-feed.yml): it asks A2Z OPS for the next
// delivered client video, downloads it from OPS, makes the web copies the website serves (Full HD, a 720p copy and a cover),
// attaches them to this repo's release and tells OPS. OPS checks the files are really there before the video shows on
// https://a2zstudioss.com/ar/work. It also deletes the files of videos whose client said no.
// GitHub fires the schedule only now and then (once in the first 21 hours), so a run that ends with videos still waiting
// says `more=true` and the workflow starts the next run at once; the chain stops when OPS has nothing left.
//
// OPS knows this run is ours from GitHub's signed OpenID Connect token (no password or key anywhere).
// The logs of a public repo are public: only video ids and numbers are printed, never a file or client name.
import { spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const OPS = (process.env.OPS_URL || "https://ops.a2zstudioss.com").replace(/\/$/, "");
const REPO = process.env.GITHUB_REPOSITORY || "a2zstudios-admin/a2z-work-videos";
const GH = process.env.GH_BIN || "gh";
const FF = process.env.FFMPEG_DIR ? (name) => path.join(process.env.FFMPEG_DIR, name) : (name) => name;
const BUDGET_MS = (Number(process.env.WORK_BUDGET_MINUTES) || 40) * 60000;
const LIMIT = Number(process.env.WORK_LIMIT) || 0; // 0 = as many as the time allows
const RELEASE_ROOM = 990; // GitHub allows 1,000 files on one release
const started = Date.now();
const scratch = path.join(os.tmpdir(), "work-feed");

function run(bin, args, quiet = false) {
  // A .mjs stand-in for gh is run with node (local tests only).
  const result = bin.endsWith(".mjs") ? spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) : spawnSync(bin, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    const tail = String(result.stderr || result.error || "").split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300);
    throw new Error(`${path.basename(bin)} failed${quiet ? "" : `: ${tail}`}`);
  }
  return result.stdout;
}

// ---- talking to OPS ----
let token = { value: "", at: 0 };
async function auth() {
  if (process.env.WORK_TOKEN) return process.env.WORK_TOKEN; // local tests only
  if (token.value && Date.now() - token.at < 3 * 60000) return token.value;
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw new Error("no GitHub token: the workflow needs `permissions: id-token: write`");
  const response = await fetch(`${url}&audience=a2z-ops-work`, { headers: { Authorization: `bearer ${bearer}` } });
  const json = await response.json().catch(() => ({}));
  if (!json.value) throw new Error(`GitHub gave no token (${response.status})`);
  token = { value: json.value, at: Date.now() };
  return token.value;
}
// OPS restarts for a minute or two whenever it is updated: a call that gets no answer (or a 5xx) is tried again, 5 times
// 30 seconds apart, before the run gives up on it.
const RETRY_MS = Number(process.env.WORK_RETRY_MS) || 30000;
async function ops(pathname, body) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${OPS}${pathname}`, { method: "POST", headers: { Authorization: `Bearer ${await auth()}`, "Content-Type": "application/json" }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(90000) });
      const text = await response.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (response.status >= 500 && attempt < 5) throw new Error(`OPS ${response.status}`);
      return { status: response.status, json };
    } catch (error) {
      if (attempt >= 5) throw error;
      console.log(`OPS did not answer (${String(error?.message || error).slice(0, 80)}); trying again in ${Math.round(RETRY_MS / 1000)} s`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
async function download(job, file) {
  const response = await fetch(`${OPS}${job.source}`, { headers: { Authorization: `Bearer ${await auth()}` } });
  if (!response.ok || !response.body) throw new Error(`OPS gave ${response.status} for the video`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
}

// ---- the release ----
let release = null; // { tag, count }
function releaseWithRoom(files) {
  if (!release) {
    const list = JSON.parse(run(GH, ["release", "list", "-R", REPO, "--limit", "100", "--json", "tagName"]) || "[]");
    const tags = list.map((entry) => entry.tagName).filter((tag) => /^work-v\d+$/.test(tag)).sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)));
    const tag = tags[0] || "work-v1";
    const count = tags.length ? JSON.parse(run(GH, ["release", "view", tag, "-R", REPO, "--json", "assets"])).assets.length : RELEASE_ROOM;
    release = { tag, count };
  }
  if (release.count + files > RELEASE_ROOM) {
    const next = `work-v${Number(release.tag.slice(6)) + 1}`;
    run(GH, ["release", "create", next, "-R", REPO, "--title", next, "--notes", "Web copies of the videos on https://a2zstudioss.com/ar/work (added by the work-feed workflow)."]);
    release = { tag: next, count: 0 };
    console.log(`new release ${next}`);
  }
  return release.tag;
}

// ---- one video ----
function probe(file) {
  const json = JSON.parse(run(FF("ffprobe"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation:stream_tags=rotate:format=duration", "-of", "json", file], true));
  const stream = (json.streams || [])[0] || {};
  let width = Number(stream.width) || 0, height = Number(stream.height) || 0;
  const turn = Math.abs(Number((stream.side_data_list || []).find((entry) => entry.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0)) % 180;
  if (turn === 90) [width, height] = [height, width];
  return { width, height, seconds: Number(json.format?.duration) || 0 };
}

// The same settings as the hand-made copies of 30 Nov 2026: Full HD master (long side 1920, CRF 20, up to 60 fps), a 720p copy
// for slow connections (CRF 23, up to 30 fps), and a light cover (long side 1280) from the first second.
function encode(input, out, seconds) {
  const even = (portrait, landscape) => `scale='if(gt(iw,ih),trunc(min(${landscape},iw)/2)*2,trunc(min(${portrait},iw)/2)*2)':-2:flags=lanczos`;
  const common = ["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart"];
  run(FF("ffmpeg"), ["-v", "error", "-y", "-i", input, "-vf", even(1080, 1920), "-fpsmax", "60", "-crf", "20", "-maxrate", "8000k", "-bufsize", "16000k", "-b:a", "160k", ...common, out.master]);
  run(FF("ffmpeg"), ["-v", "error", "-y", "-i", out.master, "-vf", even(720, 1280), "-fpsmax", "30", "-crf", "23", "-maxrate", "3000k", "-bufsize", "6000k", "-b:a", "128k", ...common, out.light]);
  run(FF("ffmpeg"), ["-v", "error", "-y", "-ss", String(Math.min(1, Math.max(0, seconds / 2))), "-i", out.master, "-frames:v", "1", "-vf", "scale='if(gt(iw,ih),1280,720)':-2:flags=lanczos", "-q:v", "6", out.cover]);
}

async function prepare(job, maxSeconds) {
  const dir = path.join(scratch, job.id);
  await rm(dir, { recursive: true, force: true }); await mkdir(dir, { recursive: true });
  const original = path.join(dir, "original");
  const out = { master: path.join(dir, `${job.id}.mp4`), light: path.join(dir, `${job.id}-720.mp4`), cover: path.join(dir, `${job.id}-c.jpg`) };
  const report = async (result) => {
    // OPS not answering at all: the video stays taken for an hour, then it is handed out again.
    let reply;
    try { reply = await ops("/api/work-runner/done", { id: job.id, ...result }); }
    catch (error) { console.log(`${job.id}: could not tell OPS (${String(error?.message || error).slice(0, 80)}); it comes back in an hour`); return null; }
    console.log(`${job.id}: ${result.ok ? `on ${result.tag}, ${Math.round(result.seconds)} s, ${result.width}x${result.height}` : `${result.skip ? "set aside" : "not done"} (${result.error})`} → OPS ${reply.status} ${reply.json?.status || reply.json?.error || ""}`);
    return reply;
  };
  try {
    await download(job, original);
    const info = probe(original);
    if (!info.width || !info.height) return await report({ ok: false, skip: true, error: "الملف ده مش فيديو" });
    if (info.seconds > maxSeconds) return await report({ ok: false, skip: true, error: `الفيديو أطول من ${maxSeconds >= 120 ? `${Math.round(maxSeconds / 60)} دقايق` : `${maxSeconds} ثانية`}` });
    encode(original, out, info.seconds);
    const made = probe(out.master);
    const tag = releaseWithRoom(3);
    run(GH, ["release", "upload", tag, out.master, out.light, out.cover, "--clobber", "-R", REPO]);
    release.count += 3;
    const sizes = await Promise.all([out.master, out.light, out.cover].map(async (file) => (await stat(file)).size));
    console.log(`${job.id}: uploaded ${sizes.map((size) => `${(size / 1048576).toFixed(1)} MB`).join(" / ")}`);
    return await report({ ok: true, tag, seconds: made.seconds || info.seconds, width: made.width, height: made.height });
  } catch (error) {
    return await report({ ok: false, error: String(error?.message || error).slice(0, 280) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function deleteFiles(removals) {
  for (const removal of removals) for (const name of removal.names) {
    try { run(GH, ["release", "delete-asset", removal.tag, name, "-y", "-R", REPO], true); } catch { /* already gone */ }
  }
}

function ffmpegReady() {
  const has = (bin) => spawnSync(FF(bin), ["-version"], { stdio: "ignore" }).status === 0;
  if (has("ffmpeg") && has("ffprobe")) return;
  console.log("installing ffmpeg");
  run("sudo", ["apt-get", "update", "-qq"], true);
  run("sudo", ["apt-get", "install", "-y", "-qq", "ffmpeg"], true);
}

async function main() {
  await mkdir(scratch, { recursive: true });
  let done = 0, ffmpeg = false, cleaned = false, empty = false, stalled = "";
  while (Date.now() - started < BUDGET_MS && (!LIMIT || done < LIMIT)) {
    let reply;
    try { reply = await ops("/api/work-runner/claim", { limit: 1, note: `run ${process.env.GITHUB_RUN_ID || "local"}` }); }
    catch (error) { stalled = String(error?.message || error).slice(0, 120); break; }
    if (reply.status !== 200 || !reply.json?.ok) { stalled = `OPS answered ${reply.status} ${reply.json?.reason || reply.json?.error || ""}`.trim(); break; }
    const { jobs = [], removals = [], maxSeconds = 600 } = reply.json;
    if (!cleaned && removals.length) {
      deleteFiles(removals);
      const confirm = await ops("/api/work-runner/removed", { ids: removals.map((removal) => removal.id) });
      console.log(`deleted the files of ${removals.length} video(s) whose client said no → OPS ${confirm.status}`);
      cleaned = true;
    }
    if (!jobs.length) { empty = true; break; }
    if (!ffmpeg) { ffmpegReady(); ffmpeg = true; }
    for (const job of jobs) { await prepare(job, maxSeconds); done += 1; }
  }
  console.log(done ? `prepared ${done} video(s) in ${Math.round((Date.now() - started) / 1000)} s` : stalled ? "nothing prepared" : "nothing new");
  if (stalled) console.log(`stopped early: ${stalled}`);
  // The workflow starts the next run (never for a run asked for a set number) when the time ran out with videos still
  // waiting, or when OPS stopped answering after this run had made progress (OPS was most likely being updated).
  // A run that got nothing done because OPS did not answer ends the chain and is marked failed; the schedule picks it up.
  const timeUp = Date.now() - started >= BUDGET_MS;
  const more = !LIMIT && (stalled ? done > 0 : timeUp && !empty);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `more=${more}\n`);
  if (more) console.log("more videos are waiting: the next run starts now");
  if (stalled && !done) process.exitCode = 1;
}

main().catch((error) => { console.error(`stopped: ${error?.message || error}`); process.exit(1); });
