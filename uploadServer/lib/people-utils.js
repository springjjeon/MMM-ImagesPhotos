const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { notifyMagicMirrorRefresh } = require("./process-utils");

const MODULE_ROOT = path.join(__dirname, "..", "..");
const CACHE_DIR = path.join(MODULE_ROOT, ".cache");
const PEOPLE_INDEX_FILE = path.join(CACHE_DIR, "people-index.json");
const PROGRESS_FILE = path.join(CACHE_DIR, "people-scan-progress.json");
const FACE_THUMBS_DIR = path.join(CACHE_DIR, "face-thumbs");
const SCAN_SCRIPT = path.join(MODULE_ROOT, "faceDetection", "people_scan.py");

let activeScanProc = null;
let cachedIndex = null;
let cachedIndexMtimeMs = 0;
let cachedSummaryBase = null;
let cachedSummaryMtimeMs = 0;

function defaultIndex() {
	return {
		version: 1,
		updatedAt: Date.now(),
		scanStatus: { running: false, scannedFiles: 0, totalFiles: 0, totalFaces: 0, peopleCount: 0, lastScanAt: 0 },
		people: {},
		photos: {}
	};
}

function loadPeopleIndex() {
	try {
		if (fs.existsSync(PEOPLE_INDEX_FILE)) {
			const st = fs.statSync(PEOPLE_INDEX_FILE);
			if (cachedIndex && st.mtimeMs === cachedIndexMtimeMs) {
				return cachedIndex;
			}
			const parsed = JSON.parse(fs.readFileSync(PEOPLE_INDEX_FILE, "utf8"));
			if (parsed && typeof parsed === "object") {
				parsed.people = parsed.people || {};
				parsed.photos = parsed.photos || {};
				parsed.scanStatus = parsed.scanStatus || {};
				cachedIndex = parsed;
				cachedIndexMtimeMs = st.mtimeMs;
				cachedSummaryBase = null;
				return parsed;
			}
		}
	} catch (err) {
		console.warn(`[people-utils] Failed to load people index: ${err.message}`);
	}
	cachedIndex = null;
	cachedIndexMtimeMs = 0;
	cachedSummaryBase = null;
	return defaultIndex();
}

function savePeopleIndex(indexData) {
	if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
	indexData.updatedAt = Date.now();
	const tmp = `${PEOPLE_INDEX_FILE}.tmp.${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify(indexData), "utf8");
	fs.renameSync(tmp, PEOPLE_INDEX_FILE);
	try {
		cachedIndex = indexData;
		cachedIndexMtimeMs = fs.statSync(PEOPLE_INDEX_FILE).mtimeMs;
	} catch (_) {
		cachedIndex = null;
		cachedIndexMtimeMs = 0;
	}
	cachedSummaryBase = null;
}

function readScanProgress() {
	try {
		if (fs.existsSync(PROGRESS_FILE)) {
			const parsed = JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf8"));
			// Guard against stale running flag if process exited unexpectedly (> 10 min without update)
			if (parsed && parsed.running && !activeScanProc && Date.now() - (parsed.updatedAt || 0) > 10 * 60 * 1000) {
				parsed.running = false;
			}
			return parsed;
		}
	} catch (_) {}
	return { running: Boolean(activeScanProc), scanned: 0, total: 0, facesFound: 0, message: "" };
}

function formatDisplayName(person) {
	if (person && person.name && person.name.trim()) {
		return person.name.trim();
	}
	const num = person && person.id ? parseInt(String(person.id).replace(/^p_/, ""), 10) : 0;
	return num ? `인물 ${num}` : "이름 없음";
}

function formatPersonCard(person) {
	const coverFaceId = person.coverFaceId || "";
	return {
		id: person.id,
		name: (person.name || "").trim(),
		displayName: formatDisplayName(person),
		birthDate: (person.birthDate || "").trim(),
		hidden: Boolean(person.hidden),
		photoCount: Number(person.photoCount || 0),
		coverFaceId,
		coverThumbUrl: coverFaceId ? `/face-thumb/${encodeURIComponent(coverFaceId)}.jpg` : ""
	};
}

function recomputeCounts(indexData) {
	const photoSets = new Map();
	const bestFace = new Map();

	for (const [relPath, photo] of Object.entries(indexData.photos || {})) {
		const faces = Array.isArray(photo && photo.faces) ? photo.faces : [];
		for (const face of faces) {
			const pid = face.personId;
			if (!pid || !indexData.people[pid]) continue;
			if (!photoSets.has(pid)) photoSets.set(pid, new Set());
			photoSets.get(pid).add(relPath);
			const q = Number(face.quality || 0);
			const prev = bestFace.get(pid);
			if (!prev || q > prev.q) {
				bestFace.set(pid, { q, faceId: face.faceId });
			}
		}
	}

	for (const [pid, pinfo] of Object.entries(indexData.people || {})) {
		pinfo.photoCount = photoSets.has(pid) ? photoSets.get(pid).size : 0;
		const best = bestFace.get(pid);
		if (best && (!pinfo.coverFaceId || !pinfo.coverPinned)) {
			pinfo.coverFaceId = best.faceId;
		}
		if (pinfo.photoCount === 0 && !(pinfo.name && pinfo.name.trim())) {
			delete indexData.people[pid];
		}
	}
	indexData.scanStatus = indexData.scanStatus || {};
	indexData.scanStatus.peopleCount = Object.keys(indexData.people).length;
}

function sortPeopleList(list) {
	return list.sort((a, b) => {
		const aNamed = a.name ? 1 : 0;
		const bNamed = b.name ? 1 : 0;
		if (aNamed !== bNamed) return bNamed - aNamed;
		if (b.photoCount !== a.photoCount) return b.photoCount - a.photoCount;
		return a.id.localeCompare(b.id);
	});
}

function getPeopleSummary() {
	const idx = loadPeopleIndex();
	const progress = readScanProgress();
	if (cachedSummaryBase && cachedSummaryMtimeMs === cachedIndexMtimeMs) {
		return { ...cachedSummaryBase, progress };
	}
	const allCards = Object.values(idx.people || {}).map(formatPersonCard);

	const main = sortPeopleList(allCards.filter((p) => !p.hidden && (p.photoCount >= 2 || p.name)));
	const singletons = sortPeopleList(allCards.filter((p) => !p.hidden && p.photoCount < 2 && !p.name));
	const hidden = sortPeopleList(allCards.filter((p) => p.hidden));

	cachedSummaryBase = {
		people: main,
		singletons,
		hidden,
		namedCount: allCards.filter((p) => !p.hidden && p.name).length,
		totalPeople: allCards.filter((p) => !p.hidden).length,
		scanStatus: idx.scanStatus || {}
	};
	cachedSummaryMtimeMs = cachedIndexMtimeMs;
	return { ...cachedSummaryBase, progress };
}

function getPersonById(personId) {
	const idx = loadPeopleIndex();
	const p = idx.people && idx.people[personId];
	return p ? formatPersonCard(p) : null;
}

function getPhotoRelPathsForPerson(personId) {
	const idx = loadPeopleIndex();
	const matched = new Set();
	for (const [relPath, photo] of Object.entries(idx.photos || {})) {
		const faces = Array.isArray(photo && photo.faces) ? photo.faces : [];
		if (faces.some((f) => f.personId === personId)) {
			matched.add(relPath);
		}
	}
	return matched;
}

function getPhotoPeople(relPath) {
	const normalized = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
	const idx = loadPeopleIndex();
	const photo = idx.photos && idx.photos[normalized];
	if (!photo || !Array.isArray(photo.faces)) return [];
	return photo.faces
		.map((f) => {
			const p = f.personId && idx.people[f.personId] ? idx.people[f.personId] : null;
			return {
				faceId: f.faceId,
				personId: f.personId || null,
				name: p ? (p.name || "").trim() : "",
				displayName: p ? formatDisplayName(p) : "미분류",
				hidden: p ? Boolean(p.hidden) : false,
				thumbUrl: f.faceId ? `/face-thumb/${encodeURIComponent(f.faceId)}.jpg` : "",
				box: Array.isArray(f.box) && f.box.length === 4 ? f.box : null,
				manual: Boolean(f.manual)
			};
		});
}

function renamePerson(personId, rawName) {
	const idx = loadPeopleIndex();
	const person = idx.people && idx.people[personId];
	if (!person) return null;
	const clean = String(rawName || "").trim().slice(0, 30);
	person.name = clean;
	savePeopleIndex(idx);
	return formatPersonCard(person);
}

function setPersonBirthDate(personId, rawDate) {
	const idx = loadPeopleIndex();
	const person = idx.people && idx.people[personId];
	if (!person) return null;
	const clean = String(rawDate || "").trim();
	if (clean !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(clean) && !/^\d{2}-\d{2}$/.test(clean)) {
		throw new Error("생일은 YYYY-MM-DD 또는 MM-DD 형식으로 입력해 주세요.");
	}
	person.birthDate = clean;
	savePeopleIndex(idx);
	return formatPersonCard(person);
}

function setPersonHidden(personId, hidden) {
	const idx = loadPeopleIndex();
	const person = idx.people && idx.people[personId];
	if (!person) return null;
	person.hidden = Boolean(hidden);
	savePeopleIndex(idx);
	return formatPersonCard(person);
}

function mergePeople(targetId, sourceIds, overrideName) {
	const idx = loadPeopleIndex();
	if (!idx.people || !idx.people[targetId]) {
		throw new Error("대상 인물을 찾을 수 없습니다.");
	}
	const validSources = Array.from(new Set(Array.isArray(sourceIds) ? sourceIds : []))
		.filter((sid) => sid && sid !== targetId && idx.people[sid]);
	if (validSources.length === 0) {
		throw new Error("병합할 인물을 1명 이상 선택해 주세요.");
	}
	const sourceSet = new Set(validSources);

	// Adopt a name / birthDate if target lacked them
	if (typeof overrideName === "string" && overrideName.trim()) {
		idx.people[targetId].name = overrideName.trim().slice(0, 30);
	} else if (!idx.people[targetId].name) {
		for (const sid of validSources) {
			if (idx.people[sid] && idx.people[sid].name) {
				idx.people[targetId].name = idx.people[sid].name;
				break;
			}
		}
	}
	if (!idx.people[targetId].birthDate) {
		for (const sid of validSources) {
			if (idx.people[sid] && idx.people[sid].birthDate) {
				idx.people[targetId].birthDate = idx.people[sid].birthDate;
				break;
			}
		}
	}
	idx.people[targetId].hidden = false;

	for (const photo of Object.values(idx.photos || {})) {
		const faces = Array.isArray(photo && photo.faces) ? photo.faces : [];
		for (const face of faces) {
			if (sourceSet.has(face.personId)) {
				face.personId = targetId;
				face.manual = true;
			}
		}
	}

	for (const sid of validSources) {
		delete idx.people[sid];
	}

	recomputeCounts(idx);
	savePeopleIndex(idx);
	return {
		mergedCount: validSources.length,
		target: formatPersonCard(idx.people[targetId])
	};
}

function nextPersonId(peopleDict) {
	let maxNum = 0;
	for (const pid of Object.keys(peopleDict || {})) {
		if (pid.startsWith("p_")) {
			const n = parseInt(pid.slice(2), 10);
			if (!Number.isNaN(n)) maxNum = Math.max(maxNum, n);
		}
	}
	return `p_${String(maxNum + 1).padStart(3, "0")}`;
}

function reassignFace(relPath, faceId, targetPersonId, newPersonName) {
	const normalized = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
	const idx = loadPeopleIndex();
	const photo = idx.photos && idx.photos[normalized];
	if (!photo || !Array.isArray(photo.faces)) {
		throw new Error("사진 얼굴 정보를 찾을 수 없습니다.");
	}
	const face = photo.faces.find((f) => f.faceId === faceId);
	if (!face) {
		throw new Error("해당 얼굴을 찾을 수 없습니다.");
	}

	let finalPid = null;
	if (targetPersonId === "__remove__") {
		face.personId = null;
		face.manual = true;
		recomputeCounts(idx);
		savePeopleIndex(idx);
		return {
			faceId,
			removed: true,
			person: null
		};
	} else if (targetPersonId === "__new__") {
		finalPid = nextPersonId(idx.people);
		idx.people[finalPid] = {
			id: finalPid,
			name: String(newPersonName || "").trim().slice(0, 30),
			hidden: false,
			coverFaceId: faceId,
			coverPinned: false,
			photoCount: 1,
			createdAt: Date.now()
		};
	} else if (targetPersonId && idx.people[targetPersonId]) {
		finalPid = targetPersonId;
		idx.people[finalPid].hidden = false;
	} else {
		throw new Error("유효한 대상 인물이 아닙니다.");
	}

	face.personId = finalPid;
	face.manual = true;
	face.verified = true;
	recomputeCounts(idx);
	savePeopleIndex(idx);

	return {
		faceId,
		removed: false,
		person: formatPersonCard(idx.people[finalPid])
	};
}

function batchReassignPersonPhotos(fromPersonId, relPaths, targetPersonId, newPersonName) {
	if (!fromPersonId) throw new Error("원본 인물 ID가 필요합니다.");
	const list = Array.isArray(relPaths) ? relPaths : [];
	if (list.length === 0) throw new Error("선택된 사진이 없습니다.");

	const idx = loadPeopleIndex();
	let finalPid = null;

	if (targetPersonId === "__remove__") {
		finalPid = null;
	} else if (targetPersonId === "__new__") {
		finalPid = nextPersonId(idx.people);
		// Pick first matching face as initial cover
		let firstFaceId = "";
		for (const rawRel of list) {
			const norm = String(rawRel || "").replace(/\\/g, "/").replace(/^\/+/, "");
			const photo = idx.photos && idx.photos[norm];
			const match = photo && Array.isArray(photo.faces) ? photo.faces.find((f) => f.personId === fromPersonId) : null;
			if (match) {
				firstFaceId = match.faceId;
				break;
			}
		}
		idx.people[finalPid] = {
			id: finalPid,
			name: String(newPersonName || "").trim().slice(0, 30),
			hidden: false,
			coverFaceId: firstFaceId,
			coverPinned: false,
			photoCount: 0,
			createdAt: Date.now()
		};
	} else if (targetPersonId && idx.people[targetPersonId]) {
		if (targetPersonId === fromPersonId) {
			throw new Error("같은 인물로는 이동할 수 없습니다.");
		}
		finalPid = targetPersonId;
		idx.people[finalPid].hidden = false;
	} else {
		throw new Error("유효한 대상 인물이 아닙니다.");
	}

	let updatedFaces = 0;
	let updatedPhotos = 0;
	for (const rawRel of list) {
		const norm = String(rawRel || "").replace(/\\/g, "/").replace(/^\/+/, "");
		const photo = idx.photos && idx.photos[norm];
		if (!photo || !Array.isArray(photo.faces)) continue;
		let touched = false;
		for (const face of photo.faces) {
			if (face.personId === fromPersonId) {
				face.personId = finalPid;
				face.manual = true;
				if (finalPid) face.verified = true;
				updatedFaces++;
				touched = true;
			}
		}
		if (touched) updatedPhotos++;
	}

	recomputeCounts(idx);
	savePeopleIndex(idx);

	return {
		updatedFaces,
		updatedPhotos,
		removed: targetPersonId === "__remove__",
		targetPerson: finalPid && idx.people[finalPid] ? formatPersonCard(idx.people[finalPid]) : null
	};
}

function verifyFace(relPath, faceId) {
	const normalized = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
	const idx = loadPeopleIndex();
	const photo = idx.photos && idx.photos[normalized];
	if (!photo || !Array.isArray(photo.faces)) {
		throw new Error("사진 얼굴 정보를 찾을 수 없습니다.");
	}
	const face = photo.faces.find((f) => f.faceId === faceId);
	if (!face) {
		throw new Error("해당 얼굴을 찾을 수 없습니다.");
	}
	face.verified = true;
	face.manual = true;
	savePeopleIndex(idx);
	return { faceId, verified: true };
}

function auditPersonOutliers(personId, options, callback) {
	if (!personId) return callback(new Error("personId가 필요합니다."));
	const maxSim = typeof options.maxSim === "number" ? options.maxSim : 0.41;
	const limit = typeof options.limit === "number" ? options.limit : 80;
	execFile(
		"python3",
		[SCAN_SCRIPT, "audit", String(personId), "--max-sim", String(maxSim), "--limit", String(limit)],
		{ timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
		(err, stdout, stderr) => {
			if (err) {
				return callback(new Error(stderr ? stderr.trim() : err.message));
			}
			try {
				const parsed = JSON.parse(stdout);
				if (!parsed.ok) return callback(new Error(parsed.error || "점검 실패"));
				const suspects = (parsed.suspects || []).map((s) => {
					const enc = String(s.relPath || "").split("/").map(encodeURIComponent).join("/");
					return {
						...s,
						photoThumbUrl: `/thumb/${enc}`,
						photoFullUrl: `/uploads/${enc}`,
						faceThumbUrl: s.faceId ? `/face-thumb/${encodeURIComponent(s.faceId)}.jpg` : ""
					};
				});
				callback(null, { ...parsed, suspects });
			} catch (parseErr) {
				callback(new Error(`점검 결과 파싱 실패: ${parseErr.message}`));
			}
		}
	);
}

function triggerBackgroundScan(options = {}) {
	const mode = options.mode || "incremental";
	if (activeScanProc) {
		return { started: false, alreadyRunning: true, message: "이미 인물 인식 스캔이 진행 중입니다." };
	}
	if (!fs.existsSync(SCAN_SCRIPT)) {
		return { started: false, alreadyRunning: false, message: "스캔 스크립트를 찾을 수 없습니다." };
	}

	let args = [SCAN_SCRIPT, "scan"];
	if (mode === "full") {
		args = [SCAN_SCRIPT, "scan", "--full"];
	} else if (mode === "recluster") {
		args = [SCAN_SCRIPT, "recluster"];
	} else if (mode === "single" && options.relPath) {
		args = [SCAN_SCRIPT, "single", options.relPath];
	}

	try {
		const proc = spawn("python3", args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env
		});
		activeScanProc = proc;
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (d) => { stdout += d.toString(); });
		proc.stderr.on("data", (d) => { stderr += d.toString(); });
		proc.on("close", (code) => {
			activeScanProc = null;
			if (code === 0) {
				console.log(`[people-utils] Scan (${mode}) finished: ${stdout.trim()}`);
				notifyMagicMirrorRefresh(() => {});
			} else {
				console.error(`[people-utils] Scan (${mode}) failed (code=${code}): ${stderr.trim()}`);
			}
		});
		proc.on("error", (err) => {
			activeScanProc = null;
			console.error(`[people-utils] Scan spawn error: ${err.message}`);
		});
		return { started: true, alreadyRunning: false, mode };
	} catch (err) {
		activeScanProc = null;
		return { started: false, alreadyRunning: false, message: err.message };
	}
}

module.exports = {
	FACE_THUMBS_DIR,
	PEOPLE_INDEX_FILE,
	loadPeopleIndex,
	getPeopleSummary,
	getPersonById,
	getPhotoRelPathsForPerson,
	getPhotoPeople,
	renamePerson,
	setPersonBirthDate,
	setPersonHidden,
	mergePeople,
	reassignFace,
	batchReassignPersonPhotos,
	verifyFace,
	auditPersonOutliers,
	triggerBackgroundScan
};
