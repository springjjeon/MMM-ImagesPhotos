const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { exec, execFile } = require("child_process");
const exifParser = require("exif-parser");
const fileUtils = require("../lib/file-utils");
const {
	isMagicMirrorRunning,
	callMagicMirrorApi,
	notifyMagicMirrorRefresh,
	restartMagicMirror
} = require("../lib/process-utils");
const videoQueue = require("../lib/video-queue");
const peopleUtils = require("../lib/people-utils");
const { render } = require("../lib/view-renderer");

const THUMB_DIR = path.join(__dirname, "..", "..", ".cache", "thumbs");
const GEOCODE_CACHE_FILE = path.join(__dirname, "..", "..", ".cache", "geocode-cache.json");
const DATE_CACHE_FILE = path.join(__dirname, "..", "..", ".cache", "exif-date-cache.json");
const BRIGHTNESS_CACHE_FILE = path.join(__dirname, "..", "..", ".cache", "brightness.json");
const DISPLAY_STATE_CACHE_FILE = path.join(__dirname, "..", "..", ".cache", "display-state.json");

function escapeHtml(str) {
	return String(str || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function readCpuTempC() {
	try {
		const raw = fs.readFileSync("/sys/class/thermal/thermal_zone0/temp", "utf8").trim();
		return Number((Number(raw) / 1000).toFixed(1));
	} catch (_) {
		return null;
	}
}

const sysProbeCache = {
	screenStatus: { value: "unknown", at: 0, ttl: 20000 },
	disk: { value: null, at: 0, ttl: 30000 },
	thumbCount: { value: 0, at: 0, ttl: 20000 },
	visibleFolders: { value: null, at: 0, ttl: 20000 }
};

function countThumbCache() {
	const now = Date.now();
	if (sysProbeCache.thumbCount.at > 0 && now - sysProbeCache.thumbCount.at < sysProbeCache.thumbCount.ttl) {
		return sysProbeCache.thumbCount.value;
	}
	try {
		const count = fs.existsSync(THUMB_DIR)
			? fs.readdirSync(THUMB_DIR).filter((f) => f.endsWith(".jpg")).length
			: 0;
		sysProbeCache.thumbCount.value = count;
		sysProbeCache.thumbCount.at = now;
		return count;
	} catch (_) {
		return sysProbeCache.thumbCount.value || 0;
	}
}

function readDiskUsage(callback) {
	const now = Date.now();
	if (sysProbeCache.disk.at > 0 && now - sysProbeCache.disk.at < sysProbeCache.disk.ttl) {
		return callback(sysProbeCache.disk.value);
	}
	exec("df -BG --output=size,used,avail,pcent / | tail -n 1", { timeout: 3000 }, (err, stdout) => {
		if (err || !stdout) return callback(sysProbeCache.disk.value);
		const parts = stdout.trim().split(/\s+/);
		if (parts.length >= 4) {
			const val = { total: parts[0], used: parts[1], avail: parts[2], percent: parts[3] };
			sysProbeCache.disk.value = val;
			sysProbeCache.disk.at = Date.now();
			return callback(val);
		}
		callback(sysProbeCache.disk.value);
	});
}

function readScreenStatus(callback) {
	const now = Date.now();
	if (sysProbeCache.screenStatus.at > 0 && now - sysProbeCache.screenStatus.at < sysProbeCache.screenStatus.ttl) {
		return callback(sysProbeCache.screenStatus.value);
	}
	execFile("/home/pi/ddc.sh", ["status"], { timeout: 4000 }, (err, stdout) => {
		if (err) return callback(sysProbeCache.screenStatus.value || "unknown");
		const status = (stdout || "").trim().toLowerCase();
		const resolved = status === "on" || status === "off" ? status : "unknown";
		sysProbeCache.screenStatus.value = resolved;
		sysProbeCache.screenStatus.at = Date.now();
		callback(resolved);
	});
}

function readDisplayStateSync() {
	const defaults = {
		galleryMode: false,
		filterMode: "all",
		filterFolder: "",
		filterPerson: "",
		updateIntervalMs: 9000,
		motionStyle: "cinematic",
		transitionMode: "black"
	};
	try {
		if (fs.existsSync(DISPLAY_STATE_CACHE_FILE)) {
			const parsed = JSON.parse(fs.readFileSync(DISPLAY_STATE_CACHE_FILE, "utf8"));
			if (parsed && typeof parsed === "object") {
				return {
					galleryMode: Boolean(parsed.galleryMode),
					filterMode: ["all", "favorites", "faces", "videos", "folder", "person"].includes(parsed.filterMode) ? parsed.filterMode : "all",
					filterFolder: typeof parsed.filterFolder === "string" ? parsed.filterFolder : "",
					filterPerson: typeof parsed.filterPerson === "string" ? parsed.filterPerson : "",
					updateIntervalMs: typeof parsed.updateIntervalMs === "number" && parsed.updateIntervalMs >= 3000 ? Math.min(120000, Math.round(parsed.updateIntervalMs)) : 9000,
					motionStyle: ["cinematic", "calm", "still"].includes(parsed.motionStyle) ? parsed.motionStyle : "cinematic",
					transitionMode: ["black", "crossfade"].includes(parsed.transitionMode) ? parsed.transitionMode : "black"
				};
			}
		}
	} catch (_) {}
	return defaults;
}

function saveDisplayStateSync(state) {
	const dir = path.dirname(DISPLAY_STATE_CACHE_FILE);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	const tmp = `${DISPLAY_STATE_CACHE_FILE}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
	fs.renameSync(tmp, DISPLAY_STATE_CACHE_FILE);
}

function readBrightnessSync() {
	try {
		if (fs.existsSync(BRIGHTNESS_CACHE_FILE)) {
			const parsed = JSON.parse(fs.readFileSync(BRIGHTNESS_CACHE_FILE, "utf8"));
			if (parsed && typeof parsed.brightness === "number") {
				return Math.max(15, Math.min(100, Math.round(parsed.brightness)));
			}
		}
	} catch (_) {}
	return 100;
}

function saveBrightnessSync(val) {
	const dir = path.dirname(BRIGHTNESS_CACHE_FILE);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	const tmp = `${BRIGHTNESS_CACHE_FILE}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify({ brightness: val, updatedAt: Date.now() }), "utf8");
	fs.renameSync(tmp, BRIGHTNESS_CACHE_FILE);
}

function readBrightness(callback) {
	callback(readBrightnessSync());
}

function setBrightness(value, callback) {
	const clamped = Math.max(15, Math.min(100, Math.round(Number(value))));
	if (Number.isNaN(clamped)) return callback(new Error("Invalid brightness value"));
	try {
		saveBrightnessSync(clamped);
	} catch (err) {
		return callback(err);
	}
	callMagicMirrorApi("POST", "/brightness", { value: clamped }, () => {
		callback(null, clamped);
	});
}

function createManagementRouter(uploadDir) {
	const router = express.Router();

	// --- Folder Management (Live Zero-Restart Refresh) ---
	router.post("/toggle-folder", (req, res) => {
		fileUtils.toggleFolderVisibility(uploadDir, req.body.folderName);
		notifyMagicMirrorRefresh(() => res.redirect("/#folders"));
	});

	router.post("/api/folder/toggle", (req, res) => {
		const folderName = req.body && req.body.folderName;
		const result = fileUtils.toggleFolderVisibility(uploadDir, folderName);
		if (!result) return res.status(404).json({ ok: false, error: "폴더를 찾을 수 없습니다." });
		notifyMagicMirrorRefresh(() => {
			res.json({ ok: true, ...result });
		});
	});

	router.post("/show-all-folders", (req, res) => {
		fileUtils.renameAllDirectories(uploadDir, true);
		notifyMagicMirrorRefresh(() => res.redirect("/#folders"));
	});

	router.post("/hide-all-folders", (req, res) => {
		fileUtils.renameAllDirectories(uploadDir, false);
		notifyMagicMirrorRefresh(() => res.redirect("/#folders"));
	});

	router.post("/delete-folder", (req, res) => {
		const { folderName } = req.body;
		const protectedFolders = [path.basename(uploadDir), "mobileUpload"];
		const folderPath = path.join(uploadDir, folderName);
		if (protectedFolders.includes(path.basename(folderPath))) {
			return res.status(403).send('기본 폴더는 삭제할 수 없습니다. <a href="/">돌아가기</a>');
		}
		fileUtils.deleteFolder(uploadDir, folderName);
		notifyMagicMirrorRefresh(() => res.redirect("/#folders"));
	});

	router.post("/create-subfolder", (req, res) => {
		const { parentFolder, subfolderName } = req.body;
		if (!parentFolder || !subfolderName || subfolderName.trim() === "") {
			return res.status(400).send('<h1>❌ 잘못된 요청</h1><p>상위 폴더와 하위 폴더 이름이 모두 필요합니다.</p><a href="/">돌아가기</a>');
		}
		const trimmedSubfolderName = subfolderName.trim();
		if (trimmedSubfolderName.includes("..") || trimmedSubfolderName.includes("/") || trimmedSubfolderName.includes("\\")) {
			return res.status(400).send('<h1>❌ 잘못된 폴더명</h1><p>하위 폴더 이름에 `..`, `/`, `\\` 문자를 사용할 수 없습니다.</p><a href="/">돌아가기</a>');
		}
		try {
			const newFolderPath = path.join(uploadDir, parentFolder, trimmedSubfolderName);
			if (!fs.existsSync(newFolderPath)) {
				fs.mkdirSync(newFolderPath, { recursive: true });
			}
			notifyMagicMirrorRefresh(() => {
				res.redirect(`/manage/photos?folderName=${encodeURIComponent(parentFolder)}`);
			});
		} catch (error) {
			res.status(500).send(`<h1>❌ 폴더 생성 실패</h1><p>${escapeHtml(error.message)}</p><a href="/">돌아가기</a>`);
		}
	});

	// --- Photo Management Page (Folder + Virtual Albums + Person Album + Year Timeline + Search + Ajax + Swipe + Batch + Rotate) ---
	router.get("/photos", async (req, res) => {
		const virtual = (req.query.virtual || "").toString().trim().toLowerCase();
		const personId = (req.query.personId || "").toString().trim();
		const yearFilter = (req.query.year || "").toString().trim();
		const folderName = (req.query.folderName || "").toString().trim();
		const sortBy = (req.query.sortBy || "exif_desc").toString().trim();
		const queryText = (req.query.q || "").toString().trim();
		const showAll = req.query.showAll === "1";

		const isPersonView = Boolean(personId);
		const isVirtual = isPersonView || ["favorites", "recent", "videos", "all"].includes(virtual);
		if (!isVirtual && !folderName) {
			return res.redirect("/#folders");
		}

		let displayName = "";
		let subfolderListHtml = "";
		let personHeaderHtml = "";
		let mediaFiles = [];
		let totalCount = 0;
		let truncatedNoticeHtml = "";

		if (isPersonView) {
			const person = peopleUtils.getPersonById(personId);
			if (!person) {
				return res.status(404).send('<h1>❌ 해당 인물을 찾을 수 없습니다.</h1><a href="/#folders">돌아가기</a>');
			}
			const personPaths = peopleUtils.getPhotoRelPathsForPerson(personId);
			displayName = `👤 ${person.displayName}`;
			const allPersonMedia = fileUtils.getMediaFilesByRelPaths(uploadDir, personPaths, { sortBy, query: queryText });

			// Build year timeline counts across all of this person's photos
			const yearCounts = new Map();
			const getFileYear = (f) => {
				const m = String(f.dateLabel || "").match(/^(\d{4})/);
				return m ? m[1] : "미상";
			};
			for (const f of allPersonMedia) {
				const y = getFileYear(f);
				yearCounts.set(y, (yearCounts.get(y) || 0) + 1);
			}
			const sortedYears = Array.from(yearCounts.keys()).sort((a, b) => {
				if (a === "미상") return 1;
				if (b === "미상") return -1;
				return b.localeCompare(a);
			});

			mediaFiles = yearFilter
				? allPersonMedia.filter((f) => getFileYear(f) === yearFilter)
				: allPersonMedia;
			totalCount = mediaFiles.length;
			if (!queryText && !showAll && mediaFiles.length > 240) {
				mediaFiles = mediaFiles.slice(0, 240);
				truncatedNoticeHtml = `
					<div class="truncation-banner">
						전체 ${totalCount}개 중 최신 240개를 표시 중입니다.
						<a href="/manage/photos?personId=${encodeURIComponent(personId)}${yearFilter ? `&year=${encodeURIComponent(yearFilter)}` : ""}&sortBy=${encodeURIComponent(sortBy)}&showAll=1" class="mini-link-btn">전체 ${totalCount}개 모두 보기</a>
					</div>`;
			}

			const yearPillsHtml = sortedYears.length > 1
				? `<div class="year-timeline-bar">
					<a href="/manage/photos?personId=${encodeURIComponent(personId)}&sortBy=${encodeURIComponent(sortBy)}" class="yt-pill ${!yearFilter ? "active" : ""}">전체 <span>${allPersonMedia.length}</span></a>
					${sortedYears
						.map((y) => `<a href="/manage/photos?personId=${encodeURIComponent(personId)}&year=${encodeURIComponent(y)}&sortBy=${encodeURIComponent(sortBy)}" class="yt-pill ${yearFilter === y ? "active" : ""}">${escapeHtml(y)}${y !== "미상" ? "년" : ""} <span>${yearCounts.get(y)}</span></a>`)
						.join("")}
				</div>`
				: "";

			const birthText = person.birthDate
				? ` · 🎂 ${escapeHtml(person.birthDate)}`
				: "";
			const avatarHtml = person.coverThumbUrl
				? `<img src="${escapeHtml(person.coverThumbUrl)}" alt="${escapeHtml(person.displayName)}" class="person-banner-avatar">`
				: `<div class="person-banner-avatar person-banner-placeholder">👤</div>`;
			personHeaderHtml = `
				<div class="person-banner" id="person-banner" data-person-id="${escapeHtml(person.id)}" data-person-name="${escapeHtml(person.name)}" data-person-birth="${escapeHtml(person.birthDate || "")}" data-person-hidden="${person.hidden ? "1" : "0"}">
					${avatarHtml}
					<div class="person-banner-body">
						<div class="person-banner-title" id="person-banner-title">${escapeHtml(person.displayName)}</div>
						<div class="person-banner-sub">인식된 사진 ${allPersonMedia.length}장${yearFilter ? ` (${escapeHtml(yearFilter)}년 ${totalCount}장)` : ""}${birthText}${person.hidden ? " · 숨김 상태" : ""}</div>
						<div class="person-banner-actions">
							<button type="button" class="batch-btn info-btn" onclick="playPersonOnFrame('${escapeHtml(person.id)}')">📺 이 인물만 액자 재생</button>
							<button type="button" class="batch-btn" style="background:#0ca678;" onclick="openAuditModal()">🔍 오분류 점검</button>
							<button type="button" class="batch-btn" style="background:#e64980;" onclick="editPersonBirthDate()">🎂 생일${person.birthDate ? " 수정" : " 등록"}</button>
							<button type="button" class="batch-btn show-all-btn" onclick="renameCurrentPerson()">✏️ 이름 변경</button>
							<button type="button" class="batch-btn" style="background:#7048e8;" onclick="openPersonPickerForMerge()">🔀 다른 인물에 합치기</button>
							<button type="button" class="batch-btn hide-all-btn" onclick="toggleHideCurrentPerson()">${person.hidden ? "👁️ 인물 보이기" : "🙈 인물 숨기기"}</button>
						</div>
					</div>
				</div>
				${yearPillsHtml}`;
		} else if (isVirtual) {
			const titles = {
				favorites: "⭐ 전체 즐겨찾기",
				recent: "🆕 최근 촬영 사진",
				videos: "🎬 전체 동영상",
				all: queryText ? `🔍 검색: "${queryText}"` : "🖼️ 전체 사진 모아보기"
			};
			displayName = titles[virtual] || "전체 사진";
			mediaFiles = fileUtils.getAllMediaFiles(uploadDir, { mode: virtual, sortBy, query: queryText });
			totalCount = mediaFiles.length;

			if ((virtual === "recent" || virtual === "all") && !queryText && !showAll && mediaFiles.length > 240) {
				mediaFiles = mediaFiles.slice(0, 240);
				truncatedNoticeHtml = `
					<div class="truncation-banner">
						전체 ${totalCount}개 중 최신 240개를 표시 중입니다.
						<a href="/manage/photos?virtual=${encodeURIComponent(virtual)}&sortBy=${encodeURIComponent(sortBy)}&showAll=1" class="mini-link-btn">전체 ${totalCount}개 모두 보기</a>
					</div>`;
			}
		} else {
			const safe = fileUtils.resolveSafeUploadPath(uploadDir, folderName);
			if (!safe || !fs.existsSync(safe.fullPath)) {
				return res.status(404).send('<h1>❌ 폴더를 찾을 수 없습니다.</h1><a href="/">돌아가기</a>');
			}
			displayName = `📁 ${folderName.replace(/!/g, "").split("/").join(" / ")}`;

			const subfolders = await fileUtils.getSubdirectories(safe.fullPath);
			if (subfolders.length > 0) {
				subfolderListHtml = `
					<div class="subfolder-list-container">
						<h4>하위 폴더</h4>
						<div class="subfolder-grid">
							${subfolders
								.map((sub) => {
									const subFullPath = path.join(folderName, sub.name).split(path.sep).join("/");
									const displaySubName = sub.isHidden ? sub.name.substring(1) : sub.name;
									return `
										<a href="/manage/photos?folderName=${encodeURIComponent(subFullPath)}" class="subfolder-link ${sub.isHidden ? "is-hidden" : ""}">
											<span class="subfolder-icon">📁</span>
											<span class="subfolder-name">${escapeHtml(displaySubName)}</span>
										</a>`;
								})
								.join("")}
						</div>
					</div>`;
			}

			mediaFiles = fileUtils.getMediaFiles(safe.fullPath, sortBy, uploadDir);
			totalCount = mediaFiles.length;
		}

		const photoListHtml =
			mediaFiles.length > 0
				? mediaFiles
						.map((fileInfo, idx) => {
							const file = fileInfo.name;
							const isHidden = fileInfo.isHidden;
							const displayFileName = isHidden ? file.substring(1) : file;
							const encodedRel = fileInfo.relPath.split("/").map(encodeURIComponent).join("/");
							const fullUrl = `/uploads/${encodedRel}`;
							const thumbUrl = `/thumb/${encodedRel}`;
							const downloadUrl = `/download/${encodedRel}`;
							const ext = fileInfo.ext;
							const isVideo = fileInfo.isVideo;
							const isRotatable = fileInfo.isRotatable;

							const mediaElement = isVideo
								? `<video src="${fullUrl}#t=0.5" preload="metadata" muted playsinline class="card-media"></video>`
								: `<img src="${thumbUrl}" alt="${escapeHtml(displayFileName)}" loading="lazy" decoding="async" class="card-media">`;

							const folderTag = isVirtual && fileInfo.folderRel
								? `<div class="photo-folder-tag">📁 ${escapeHtml(fileInfo.folderRel.replace(/!/g, ""))}</div>`
								: "";

							return `
								<div class="photo-card ${isHidden ? "is-hidden" : ""}"
									data-idx="${idx}"
									data-rel="${escapeHtml(fileInfo.relPath)}"
									data-url="${escapeHtml(fullUrl)}"
									data-thumb="${escapeHtml(thumbUrl)}"
									data-download="${escapeHtml(downloadUrl)}"
									data-ext="${escapeHtml(ext)}"
									data-name="${escapeHtml(displayFileName)}"
									data-date="${escapeHtml(fileInfo.dateLabel || "")}"
									data-folder="${escapeHtml(fileInfo.folderRel || "")}"
									data-fav="${fileInfo.isFavorite ? "1" : "0"}"
									data-hidden="${isHidden ? "1" : "0"}"
									data-video="${isVideo ? "1" : "0"}"
									data-rotatable="${isRotatable ? "1" : "0"}">
									<div class="photo-image-container" onclick="handleCardImageClick(this.closest('.photo-card'))">
										${mediaElement}
										<div class="select-check">✓</div>
										${isVideo ? '<div class="video-indicator">▶</div>' : ""}
										<div class="fav-corner-badge" style="display:${fileInfo.isFavorite ? "block" : "none"};">⭐</div>
										<div class="hidden-overlay" style="display:${isHidden ? "flex" : "none"};"><span>🙈 숨김</span></div>
									</div>
									<div class="photo-meta">
										<div class="photo-name" title="${escapeHtml(displayFileName)}">${escapeHtml(displayFileName)}</div>
										<div class="photo-date">🗓️ ${escapeHtml(fileInfo.dateLabel || "-")}</div>
										${folderTag}
									</div>
									<div class="photo-actions">
										<button type="button" class="action-btn cast-btn" onclick="castCard(this)" title="지금 액자에 띄우기">📺</button>
										<button type="button" class="action-btn fav-btn ${fileInfo.isFavorite ? "is-fav" : ""}" onclick="toggleFavCard(this)" title="즐겨찾기">${fileInfo.isFavorite ? "★" : "☆"}</button>
										<button type="button" class="action-btn toggle-btn ${isHidden ? "show-btn" : "hide-btn"}" onclick="toggleHideCard(this)" title="숨기기/보이기">${isHidden ? "보이기" : "숨기기"}</button>
										<button type="button" class="action-btn delete-btn" onclick="deleteCard(this)" title="삭제">삭제</button>
									</div>
								</div>`;
						})
						.join("")
				: '<p class="no-photos-message">표시할 사진·동영상이 없습니다.</p>';

		const buildSortUrl = (key) => {
			const params = new URLSearchParams();
			if (isPersonView) {
				params.set("personId", personId);
				if (yearFilter) params.set("year", yearFilter);
			} else if (isVirtual) {
				params.set("virtual", virtual);
			} else {
				params.set("folderName", folderName);
			}
			params.set("sortBy", key);
			if (queryText) params.set("q", queryText);
			if (showAll) params.set("showAll", "1");
			return `?${params.toString()}`;
		};

		const sortLink = (key, text) =>
			`<a href="${buildSortUrl(key)}" class="sort-link ${sortBy === key ? "active" : ""}">${text}</a>`;
		const sortLinks = `${sortLink("exif_desc", "촬영일 최신순")} ${sortLink("exif_asc", "오래된순")} ${sortLink("fav_first", "⭐ 즐겨찾기 우선")} ${sortLink("name_asc", "이름순")}`;

		const virtualTabsHtml = `
			<div class="virtual-tabs">
				<a href="/#folders" class="vtab ${isPersonView ? "active" : ""}">👥 인물 앨범</a>
				<a href="/manage/photos?virtual=favorites" class="vtab ${virtual === "favorites" ? "active" : ""}">⭐ 전체 즐겨찾기</a>
				<a href="/manage/photos?virtual=recent" class="vtab ${virtual === "recent" ? "active" : ""}">🆕 최근 촬영순</a>
				<a href="/manage/photos?virtual=videos" class="vtab ${virtual === "videos" ? "active" : ""}">🎬 전체 동영상</a>
			</div>`;

		const pageContent = render("manage-photos", {
			displayName: escapeHtml(displayName),
			folderName: escapeHtml(folderName),
			currentPersonId: escapeHtml(personId),
			totalCount: String(totalCount),
			shownCount: String(mediaFiles.length),
			isVirtualClass: isVirtual ? "is-virtual" : "",
			queryText: escapeHtml(queryText),
			virtualTabsHtml,
			personHeaderHtml,
			sortLinks,
			subfolderListHtml,
			truncatedNoticeHtml,
			photoListHtml
		});

		res.send(pageContent);
	});

	// --- Photo EXIF & Location Metadata API (for Lightbox & Audit Fullscreen) ---
	router.get("/api/photo/meta", (req, res) => {
		const relPath = (req.query.relPath || "").toString().trim();
		const safe = fileUtils.resolveSafeUploadPath(uploadDir, relPath);
		if (!safe || !fs.existsSync(safe.fullPath)) {
			return res.status(404).json({ ok: false, error: "파일을 찾을 수 없습니다." });
		}
		const stat = fs.statSync(safe.fullPath);
		const ext = path.extname(safe.fullPath).toLowerCase();
		const folderRel = safe.relPath.includes("/") ? safe.relPath.substring(0, safe.relPath.lastIndexOf("/")) : "";
		const meta = {
			ok: true,
			relPath: safe.relPath,
			fileName: path.basename(safe.fullPath).replace(/^!/, ""),
			folder: folderRel.replace(/!/g, ""),
			sizeBytes: stat.size,
			sizeLabel: stat.size >= 1024 * 1024 ? `${(stat.size / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(stat.size / 1024)}KB`,
			dateTime: "",
			location: "",
			camera: "",
			settings: "",
			width: null,
			height: null,
			isFavorite: fileUtils.loadFavorites().has(safe.relPath)
		};

		if ([".jpg", ".jpeg", ".tif", ".tiff"].includes(ext)) {
			try {
				const fd = fs.openSync(safe.fullPath, "r");
				const buf = Buffer.alloc(Math.min(stat.size, 65536));
				fs.readSync(fd, buf, 0, buf.length, 0);
				fs.closeSync(fd);
				const parsed = exifParser.create(buf).parse();
				if (parsed && parsed.imageSize && parsed.imageSize.width && parsed.imageSize.height) {
					const orient = parsed.tags && parsed.tags.Orientation;
					const rotated = orient >= 5 && orient <= 8;
					meta.width = rotated ? parsed.imageSize.height : parsed.imageSize.width;
					meta.height = rotated ? parsed.imageSize.width : parsed.imageSize.height;
				}
				const t = parsed && parsed.tags ? parsed.tags : null;
				if (t) {
					if (typeof t.DateTimeOriginal === "number") {
						const d = new Date(t.DateTimeOriginal * 1000);
						meta.dateTime = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
					}
					if (t.Model) meta.camera = String(t.Model).trim();
					const sp = [];
					if (t.FocalLength) sp.push(`${Math.round(t.FocalLength)}mm`);
					if (t.FNumber) sp.push(`f/${Number(t.FNumber).toFixed(1)}`);
					if (t.ExposureTime) {
						sp.push(t.ExposureTime < 1 ? `1/${Math.round(1 / t.ExposureTime)}s` : `${t.ExposureTime}s`);
					}
					if (t.ISO) sp.push(`ISO ${t.ISO}`);
					if (sp.length) meta.settings = sp.join(" ");

					if (t.GPSLatitude && t.GPSLongitude && fs.existsSync(GEOCODE_CACHE_FILE)) {
						try {
							const geo = JSON.parse(fs.readFileSync(GEOCODE_CACHE_FILE, "utf8"));
							const keyKo = `${Number(t.GPSLatitude).toFixed(4)},${Number(t.GPSLongitude).toFixed(4)},ko`;
							const keyEn = `${Number(t.GPSLatitude).toFixed(4)},${Number(t.GPSLongitude).toFixed(4)},en`;
							if (geo[keyKo]) meta.location = geo[keyKo];
							else if (geo[keyEn]) meta.location = geo[keyEn];
						} catch (_) {}
					}
				}
			} catch (_) {}
		}

		if (!meta.dateTime) {
			let dc = null;
			try {
				if (fs.existsSync(DATE_CACHE_FILE)) {
					const allDates = JSON.parse(fs.readFileSync(DATE_CACHE_FILE, "utf8"));
					dc = allDates && allDates[safe.relPath];
				}
			} catch (_) {}
			if (dc && dc.year && dc.month && dc.day) {
				meta.dateTime = `${dc.year}-${String(dc.month).padStart(2, "0")}-${String(dc.day).padStart(2, "0")}`;
			} else {
				const d = new Date(stat.mtimeMs);
				meta.dateTime = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
			}
		}

		res.json(meta);
	});

	// --- Ajax Photo Action APIs (Zero Page Reload) ---
	router.post("/api/photo/favorite", (req, res) => {
		const relPath = req.body && req.body.relPath;
		if (!relPath || typeof relPath !== "string") {
			return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		}
		const result = fileUtils.toggleFavoritePath(relPath);
		callMagicMirrorApi("POST", "/refresh", {}, () => {});
		res.json({ ok: true, relPath: fileUtils.normalizeRelPath(relPath), ...result });
	});

	router.post("/api/photo/toggle-hide", (req, res) => {
		const relPath = req.body && req.body.relPath;
		const forceHidden = typeof req.body.hidden === "boolean" ? req.body.hidden : null;
		if (!relPath || typeof relPath !== "string") {
			return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		}
		const result = fileUtils.togglePhotoByRelPath(uploadDir, relPath, forceHidden);
		if (!result) {
			return res.status(404).json({ ok: false, error: "파일을 찾을 수 없습니다." });
		}
		const encodedRel = result.newRelPath.split("/").map(encodeURIComponent).join("/");
		notifyMagicMirrorRefresh(() => {
			res.json({
				ok: true,
				...result,
				fullUrl: `/uploads/${encodedRel}`,
				thumbUrl: `/thumb/${encodedRel}`,
				downloadUrl: `/download/${encodedRel}`
			});
		});
	});

	router.post("/api/photo/delete", (req, res) => {
		const relPath = req.body && req.body.relPath;
		if (!relPath || typeof relPath !== "string") {
			return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		}
		const deleted = fileUtils.deletePhotoByRelPath(uploadDir, relPath);
		if (!deleted) {
			return res.status(404).json({ ok: false, error: "삭제할 파일을 찾을 수 없습니다." });
		}
		notifyMagicMirrorRefresh(() => {
			res.json({ ok: true, relPath: fileUtils.normalizeRelPath(relPath) });
		});
	});

	router.post("/api/photo/rotate", async (req, res) => {
		const relPath = req.body && req.body.relPath;
		const angle = req.body && req.body.angle ? Number(req.body.angle) : 90;
		if (!relPath || typeof relPath !== "string") {
			return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		}
		try {
			const result = await fileUtils.rotatePhotoByRelPath(uploadDir, relPath, angle);
			const encodedRel = result.relPath.split("/").map(encodeURIComponent).join("/");
			const bust = Date.now();
			notifyMagicMirrorRefresh(() => {
				res.json({
					ok: true,
					relPath: result.relPath,
					angle: result.angle,
					fullUrl: `/uploads/${encodedRel}?v=${bust}`,
					thumbUrl: `/thumb/${encodedRel}?v=${bust}`
				});
			});
		} catch (err) {
			res.status(500).json({ ok: false, error: err.message });
		}
	});

	router.post("/api/photos/batch", (req, res) => {
		const action = req.body && req.body.action;
		const relPaths = Array.isArray(req.body && req.body.relPaths) ? req.body.relPaths : [];
		if (!action || relPaths.length === 0) {
			return res.status(400).json({ ok: false, error: "작업과 사진 목록이 필요합니다." });
		}
		const results = [];
		for (const relPath of relPaths) {
			if (typeof relPath !== "string") continue;
			if (action === "favorite" || action === "unfavorite") {
				const r = fileUtils.setFavoritePath(relPath, action === "favorite");
				results.push({ oldRelPath: relPath, newRelPath: relPath, isFavorite: r.isFavorite });
			} else if (action === "hide" || action === "show") {
				const r = fileUtils.togglePhotoByRelPath(uploadDir, relPath, action === "hide");
				if (r) {
					const enc = r.newRelPath.split("/").map(encodeURIComponent).join("/");
					results.push({ ...r, fullUrl: `/uploads/${enc}`, thumbUrl: `/thumb/${enc}`, downloadUrl: `/download/${enc}` });
				}
			} else if (action === "delete") {
				if (fileUtils.deletePhotoByRelPath(uploadDir, relPath)) {
					results.push({ oldRelPath: relPath, deleted: true });
				}
			}
		}
		notifyMagicMirrorRefresh(() => {
			res.json({ ok: true, action, count: results.length, results });
		});
	});

	// --- Legacy Form Endpoints (Kept for Compatibility) ---
	router.post("/toggle-favorite", (req, res) => {
		const { folderName, relPath, sortBy } = req.body;
		if (relPath) {
			fileUtils.toggleFavoritePath(relPath);
			callMagicMirrorApi("POST", "/refresh", {}, () => {});
		}
		res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName || "")}&sortBy=${encodeURIComponent(sortBy || "exif_desc")}`);
	});

	router.post("/toggle-photo", (req, res) => {
		const { folderName, fileName } = req.body;
		fileUtils.togglePhotoVisibility(uploadDir, folderName, fileName);
		notifyMagicMirrorRefresh(() => res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName)}`));
	});

	router.post("/delete-photo", (req, res) => {
		const { folderName, fileName } = req.body;
		fileUtils.deletePhoto(uploadDir, folderName, fileName);
		notifyMagicMirrorRefresh(() => res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName)}`));
	});

	router.post("/delete-all-photos", (req, res) => {
		const { folderName } = req.body;
		fileUtils.deleteAllPhotosInFolder(uploadDir, folderName);
		notifyMagicMirrorRefresh(() => res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName)}`));
	});

	router.post("/show-all-photos", (req, res) => {
		const { folderName } = req.body;
		if (folderName) {
			fileUtils.renameAllPhotosInFolder(path.join(uploadDir, folderName), true);
		}
		notifyMagicMirrorRefresh(() => res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName)}`));
	});

	router.post("/hide-all-photos", (req, res) => {
		const { folderName } = req.body;
		if (folderName) {
			fileUtils.renameAllPhotosInFolder(path.join(uploadDir, folderName), false);
		}
		notifyMagicMirrorRefresh(() => res.redirect(`/manage/photos?folderName=${encodeURIComponent(folderName)}`));
	});

	// --- Display State API (Gallery Mode, Playback Filter, Slide Speed) ---
	router.get("/api/display-state", (req, res) => {
		res.json({ ok: true, ...readDisplayStateSync() });
	});

	router.post("/api/display-state", (req, res) => {
		const body = req.body || {};
		const next = readDisplayStateSync();
		if (typeof body.galleryMode === "boolean") next.galleryMode = body.galleryMode;
		if (typeof body.filterMode === "string" && ["all", "favorites", "faces", "videos", "folder", "person"].includes(body.filterMode)) {
			next.filterMode = body.filterMode;
		}
		if (typeof body.filterFolder === "string") next.filterFolder = body.filterFolder;
		if (typeof body.filterPerson === "string") next.filterPerson = body.filterPerson;
		if (typeof body.updateIntervalMs === "number" && !Number.isNaN(body.updateIntervalMs)) {
			next.updateIntervalMs = Math.max(3000, Math.min(120000, Math.round(body.updateIntervalMs)));
		}
		if (typeof body.motionStyle === "string" && ["cinematic", "calm", "still"].includes(body.motionStyle)) {
			next.motionStyle = body.motionStyle;
		}
		if (typeof body.transitionMode === "string" && ["black", "crossfade"].includes(body.transitionMode)) {
			next.transitionMode = body.transitionMode;
		}
		try {
			saveDisplayStateSync(next);
		} catch (err) {
			return res.status(500).json({ ok: false, error: err.message });
		}
		callMagicMirrorApi("POST", "/display-state", next, () => {
			res.json({ ok: true, ...next });
		});
	});

	// --- Cast Specific Photo to Frame Immediately ---
	router.post("/api/show-photo", (req, res) => {
		const relPath = req.body && req.body.relPath;
		const pause = Boolean(req.body && req.body.pause);
		if (!relPath || typeof relPath !== "string") {
			return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		}
		callMagicMirrorApi("POST", "/show-photo", { path: relPath, pause }, (err, data) => {
			if (err) return res.status(500).json({ ok: false, error: err.message });
			return res.json({ ok: true, ...data });
		});
	});

	// --- Brightness Control API (Software Dimming Overlay) ---
	router.get("/api/brightness", (req, res) => {
		readBrightness((brightness) => {
			if (brightness === null) {
				return res.status(503).json({ ok: false, error: "모니터 밝기 조회 불가" });
			}
			res.json({ ok: true, brightness });
		});
	});

	router.post("/api/brightness", (req, res) => {
		const val = req.body && req.body.value;
		setBrightness(val, (err, applied) => {
			if (err) return res.status(500).json({ ok: false, error: err.message });
			res.json({ ok: true, brightness: applied });
		});
	});

	// --- People Recognition & Album Management APIs ---
	router.get("/api/people", (req, res) => {
		res.json({ ok: true, ...peopleUtils.getPeopleSummary() });
	});

	router.get("/api/people/photo", (req, res) => {
		const relPath = (req.query.relPath || "").toString().trim();
		if (!relPath) return res.status(400).json({ ok: false, error: "사진 경로가 필요합니다." });
		const summary = peopleUtils.getPeopleSummary();
		res.json({
			ok: true,
			relPath,
			faces: peopleUtils.getPhotoPeople(relPath),
			allPeople: summary.people.concat(summary.singletons)
		});
	});

	router.post("/api/people/rename", (req, res) => {
		const personId = req.body && req.body.personId;
		const name = req.body && typeof req.body.name === "string" ? req.body.name : "";
		if (!personId) return res.status(400).json({ ok: false, error: "personId가 필요합니다." });
		const updated = peopleUtils.renamePerson(personId, name);
		if (!updated) return res.status(404).json({ ok: false, error: "인물을 찾을 수 없습니다." });
		notifyMagicMirrorRefresh(() => {
			res.json({ ok: true, person: updated });
		});
	});

	router.post("/api/people/birthdate", (req, res) => {
		const personId = req.body && req.body.personId;
		const birthDate = req.body && typeof req.body.birthDate === "string" ? req.body.birthDate : "";
		if (!personId) return res.status(400).json({ ok: false, error: "personId가 필요합니다." });
		try {
			const updated = peopleUtils.setPersonBirthDate(personId, birthDate);
			if (!updated) return res.status(404).json({ ok: false, error: "인물을 찾을 수 없습니다." });
			notifyMagicMirrorRefresh(() => {
				res.json({ ok: true, person: updated });
			});
		} catch (err) {
			res.status(400).json({ ok: false, error: err.message });
		}
	});

	router.post("/api/people/hide", (req, res) => {
		const personId = req.body && req.body.personId;
		const hidden = Boolean(req.body && req.body.hidden);
		if (!personId) return res.status(400).json({ ok: false, error: "personId가 필요합니다." });
		const updated = peopleUtils.setPersonHidden(personId, hidden);
		if (!updated) return res.status(404).json({ ok: false, error: "인물을 찾을 수 없습니다." });
		notifyMagicMirrorRefresh(() => {
			res.json({ ok: true, person: updated });
		});
	});

	router.post("/api/people/merge", (req, res) => {
		const targetId = req.body && req.body.targetId;
		const sourceIds = req.body && req.body.sourceIds;
		const name = req.body && req.body.name;
		try {
			const result = peopleUtils.mergePeople(targetId, sourceIds, name);
			notifyMagicMirrorRefresh(() => {
				res.json({ ok: true, ...result });
			});
		} catch (err) {
			res.status(400).json({ ok: false, error: err.message });
		}
	});

	router.post("/api/people/reassign-face", (req, res) => {
		const { relPath, faceId, targetPersonId, newName } = req.body || {};
		try {
			const result = peopleUtils.reassignFace(relPath, faceId, targetPersonId, newName);
			notifyMagicMirrorRefresh(() => {
				res.json({ ok: true, ...result });
			});
		} catch (err) {
			res.status(400).json({ ok: false, error: err.message });
		}
	});

	router.post("/api/people/batch-reassign", (req, res) => {
		const { fromPersonId, relPaths, targetPersonId, newName } = req.body || {};
		try {
			const result = peopleUtils.batchReassignPersonPhotos(fromPersonId, relPaths, targetPersonId, newName);
			notifyMagicMirrorRefresh(() => {
				res.json({ ok: true, ...result });
			});
		} catch (err) {
			res.status(400).json({ ok: false, error: err.message });
		}
	});

	router.get("/api/people/audit", (req, res) => {
		const personId = (req.query.personId || "").toString().trim();
		const strict = req.query.mode === "strict";
		const maxSim = strict ? 0.45 : 0.41;
		peopleUtils.auditPersonOutliers(personId, { maxSim, limit: 80 }, (err, data) => {
			if (err) return res.status(400).json({ ok: false, error: err.message });
			res.json(data);
		});
	});

	router.post("/api/people/verify-face", (req, res) => {
		const { relPath, faceId } = req.body || {};
		try {
			const result = peopleUtils.verifyFace(relPath, faceId);
			res.json({ ok: true, ...result });
		} catch (err) {
			res.status(400).json({ ok: false, error: err.message });
		}
	});

	router.post("/api/people/scan", (req, res) => {
		const mode = (req.body && req.body.mode) || "incremental";
		const allowed = ["incremental", "full", "recluster"];
		if (!allowed.includes(mode)) {
			return res.status(400).json({ ok: false, error: "지원하지 않는 스캔 모드입니다." });
		}
		const result = peopleUtils.triggerBackgroundScan({ mode });
		res.json({ ok: true, ...result });
	});

	// --- Remote Control & System Health APIs ---
	router.get("/api/system-status", async (req, res) => {
		const now = Date.now();
		let visibleFolders = sysProbeCache.visibleFolders.value;
		if (!visibleFolders || now - sysProbeCache.visibleFolders.at >= sysProbeCache.visibleFolders.ttl) {
			const allDirs = await fileUtils.getDirectories(uploadDir);
			visibleFolders = allDirs
				.map((d) => d.split(path.sep).join("/"))
				.filter((d) => !d.split("/").some((seg) => seg.startsWith("!")))
				.sort();
			sysProbeCache.visibleFolders.value = visibleFolders;
			sysProbeCache.visibleFolders.at = now;
		}
		const totalMemMB = Math.round(os.totalmem() / 1024 / 1024);
		const freeMemMB = Math.round(os.freemem() / 1024 / 1024);
		const usedMemMB = totalMemMB - freeMemMB;
		const cpuTempC = readCpuTempC();
		const favSet = fileUtils.loadFavorites();
		const thumbCacheCount = countThumbCache();
		const pSummaryObj = peopleUtils.getPeopleSummary();

		readDiskUsage((disk) => {
			isMagicMirrorRunning((mmRunning) => {
				readScreenStatus((screenStatus) => {
					const afterBrightness = (brightness) => {
						const finalize = (mmStatus) => {
							if (mmStatus && mmStatus.currentPhoto && mmStatus.currentPhoto.companionPath) {
								mmStatus.currentPhoto.companionIsFavorite = favSet.has(mmStatus.currentPhoto.companionPath);
							}
							res.json({
								ok: true,
								cpuTempC,
								memory: { usedMB: usedMemMB, totalMB: totalMemMB, percent: Math.round((usedMemMB / totalMemMB) * 100) },
								disk,
								mmRunning,
								screenStatus,
								brightness,
								displayState: readDisplayStateSync(),
								favoriteCount: favSet.size,
								thumbCacheCount,
								visibleFolders,
								peopleList: pSummaryObj.people.slice(0, 40),
								peopleSummary: {
									totalPeople: pSummaryObj.totalPeople,
									namedCount: pSummaryObj.namedCount,
									mainCount: pSummaryObj.people.length,
									scanning: Boolean(pSummaryObj.progress && pSummaryObj.progress.running)
								},
								mm: mmStatus,
								videoQueue: videoQueue.getStatus()
							});
						};

						if (mmRunning) {
							callMagicMirrorApi("GET", "/status", null, (err, data) => {
								finalize(err ? null : data);
							});
						} else {
							finalize(null);
						}
					};

					readBrightness(afterBrightness);
				});
			});
		});
	});

	router.post("/api/remote", (req, res) => {
		const action = req.body && req.body.action;
		const relPath = req.body && req.body.relPath;
		if (action === "screen-on") {
			sysProbeCache.screenStatus.at = 0;
			execFile("/home/pi/screenOn.sh", [], { timeout: 15000 }, (err) => {
				if (err) return res.status(500).json({ ok: false, error: err.message });
				sysProbeCache.screenStatus.value = "on";
				sysProbeCache.screenStatus.at = Date.now();
				return res.json({ ok: true, action });
			});
			return;
		}
		if (action === "screen-off") {
			sysProbeCache.screenStatus.at = 0;
			execFile("/home/pi/screenOff.sh", [], { timeout: 15000 }, (err) => {
				if (err) return res.status(500).json({ ok: false, error: err.message });
				sysProbeCache.screenStatus.value = "off";
				sysProbeCache.screenStatus.at = Date.now();
				return res.json({ ok: true, action });
			});
			return;
		}
		if (action === "hide-current") {
			callMagicMirrorApi("POST", "/hide-current", {}, (err, data) => {
				if (err) return res.status(500).json({ ok: false, error: err.message });
				return res.json({ ok: true, ...data });
			});
			return;
		}
		if (action === "hide-photo" && relPath) {
			const r = fileUtils.togglePhotoByRelPath(uploadDir, relPath, true);
			if (!r) return res.status(404).json({ ok: false, error: "사진을 찾을 수 없습니다." });
			notifyMagicMirrorRefresh(() => {
				callMagicMirrorApi("POST", "/control", { action: "next" }, () => {
					res.json({ ok: true, hiddenPath: r.newRelPath });
				});
			});
			return;
		}
		if (action === "toggle-favorite") {
			if (relPath) {
				const r = fileUtils.toggleFavoritePath(relPath);
				callMagicMirrorApi("POST", "/refresh", {}, () => {});
				return res.json({ ok: true, path: relPath, ...r });
			}
			callMagicMirrorApi("POST", "/favorite", {}, (err, data) => {
				if (err) return res.status(500).json({ ok: false, error: err.message });
				return res.json({ ok: true, ...data });
			});
			return;
		}
		if (["next", "prev", "pause", "resume", "toggle-pause"].includes(action)) {
			callMagicMirrorApi("POST", "/control", { action }, (err, data) => {
				if (err) return res.status(500).json({ ok: false, error: err.message });
				return res.json({ ok: true, ...data });
			});
			return;
		}
		return res.status(400).json({ ok: false, error: "Unsupported action" });
	});

	router.post("/convert-all-videos", (req, res) => {
		const started = videoQueue.enqueueAllVideos();
		res.redirect(started ? "/?status=conversion_started#status" : "/?status=conversion_running#status");
	});

	router.post("/restart-mm", (req, res) => {
		restartMagicMirror((err) => {
			if (err) {
				res.status(500).json({ success: false, message: "Failed to restart MagicMirror." });
			} else {
				res.json({ success: true, message: "MagicMirror restart initiated." });
			}
		});
	});

	return router;
}

module.exports = createManagementRouter;
