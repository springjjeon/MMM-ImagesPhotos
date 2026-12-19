/* global Log MM Module config */

/*
 * MagicMirror²
 * Module: MMM-ImagesPhotos
 *
 * By Rodrigo Ramírez Norambuena https://rodrigoramirez.com
 * MIT Licensed.
 */
const ourModuleName = "MMM-ImagesPhotos";

Module.register(ourModuleName, {
  defaults: {
    opacity: 0.9,
    animationSpeed: 500,
    updateInterval: 5000,
    getInterval: 60000,
    maxWidth: "100%",
    maxHeight: "100%",
    retryDelay: 2500,
    path: "",
    fill: false,
    blur: 8,
    sequential: false,
    debugToConsole: true,
    enableVideoPlayback: true,
    videoPlaybackMultiplier: 1.2,
    transitionMode: "black", // "black" | "crossfade"
    enablePortraitCollage: true,
    collageProbability: 0.5,
    timeCapsuleProbability: 0.35,
    landscapeFaceCropProbability: 0.45,
    stillProbability: 0.15,
    seasonalWeight: 3,
    imageEffects: [
      "ip-zoom", "ip-panright", "ip-panleft", "ip-panup", "ip-pandown",
      "ip-zoom-panright", "ip-zoom-panleft", "ip-zoom-panup", "ip-zoom-pandown",
      "ip-pan-diag-tl-br", "ip-pan-diag-tr-bl", "ip-pan-diag-bl-tr", "ip-pan-diag-br-tl",
      "ip-still",
      "ip-face-zoom"
    ],
    showExif: true,
    language: config.language,
    faceDetection: true,
    showUploadQrCode: true,
    uploadUrl: "",
    uploadPort: 8999,
    qrCodePosition: "bottom-left"
  },

  transitionDefaults: {
    blackDuration: 1000,
    fadeDuration: 1500,
    displayDuration: 5000,
    easing: "ease-in-out"
  },

  wrapper: null,
  bk: null,
  fg: null,
  fgLayers: null,
  activeLayerIdx: 0,
  overlayRoot: null,
  qrRendered: false,
  pauseBadgeEl: null,
  suspended: false,
  paused: false,
  galleryMode: false,
  filterMode: "all",
  filterFolder: "",
  filterPerson: "",
  timer: null,
  fadeTimers: [],
  fullscreen: false,
  photos: [],
  photoDeck: [],
  photoHistory: [],
  goingBack: false,
  pendingShowNow: null,
  currentPhoto: null,
  nextPhoto: null,
  lastPhotoIndex: -1,
  lastDrawnPath: null,
  serverIp: null,

  requiresVersion: "2.24.0",

  start() {
    this.loaded = false;
    this.paused = false;
    this.fadeTimers = [];
    this.photoDeck = [];
    this.photoHistory = [];
    this.goingBack = false;
    try {
      this.isMobileViewer = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("viewer") === "mobile";
    } catch (_) {
      this.isMobileViewer = false;
    }
    this.config.id = this.identifier;
    this.sendSocketNotification("CONFIG", this.config);
    try { Log.info(`${this.name}: start()`); } catch (e) {}
  },

  getStyles() {
    return ["MMM-ImagesPhotos.css"];
  },

  getScripts() {
    return [];
  },

  async getPhotos(isRefresh = false) {
    const urlApHelper = `/MMM-ImagesPhotos/photos/${this.identifier}`;
    try {
      const response = await fetch(urlApHelper);
      if (response.ok) {
        this.photos = await response.json();
        this.loaded = true;
        this.photoDeck = [];
        if (this.photos.length > 0) {
          if (!isRefresh || !this.nextPhoto) {
            this.prepareNextPhoto();
          }
        }
      } else {
        Log.error(this.name, "Could not load photos.");
        this.scheduleUpdate(this.config.retryDelay);
      }
    } catch (error) {
      Log.error(this.name, error);
      this.scheduleUpdate(this.config.retryDelay);
    }
  },

  notificationReceived(notification) {
    if (notification === "ALL_MODULES_STARTED") {
      const ourInstances = MM.getModules().withClass(ourModuleName);
      ourInstances.forEach((m) => {
        if (m.data.position.toLowerCase().startsWith("fullscreen")) {
          this.fullscreen = true;
        }
      });
    }
  },

  socketNotificationReceived(notification, payload) {
    if (notification === "READY" && payload === this.identifier) {
      this.getPhotos(false);
    }
    if (notification === "METADATA_RESPONSE" && payload.id === this.identifier) {
      if (this.config.debugToConsole) {
        Log.log(`[MMM-ImagesPhotos] METADATA_RESPONSE received for: ${payload.photo.path}`);
      }
      if (this.pendingShowNow && this.pendingShowNow.path === payload.photo.path) {
        const shouldPause = this.pendingShowNow.pause;
        this.pendingShowNow = null;
        this.nextPhoto = { ...payload.photo, forceSingle: true };
        this.clearFadeTimers();
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        this.triggerDomUpdate();
        if (shouldPause) {
          this.setPaused(true);
        }
        return;
      }
      this.nextPhoto = payload.photo;
      if (!this.currentPhoto) {
        this.triggerDomUpdate();
      }
    }
    if (notification === "SERVER_IP" && payload.id === this.identifier) {
      this.serverIp = payload.ip;
      this.ensureQrCodeOverlay();
    }
    if (notification === "PHOTOS_UPDATED" && payload.id === this.identifier) {
      Log.info(`[MMM-ImagesPhotos] Live photo list refresh triggered.`);
      this.getPhotos(true);
    }
    if (notification === "REMOTE_CONTROL" && payload.id === this.identifier) {
      this.handleRemoteControl(payload.action);
    }
    if (notification === "BRIGHTNESS_UPDATED" && payload.id === this.identifier) {
      this.applyDimOverlay(payload.brightness);
    }
    if (notification === "DISPLAY_STATE_UPDATED" && payload.id === this.identifier) {
      this.applyDisplayState(payload);
    }
    if (notification === "SHOW_PHOTO_NOW" && payload.id === this.identifier && payload.photo) {
      this.pendingShowNow = { path: payload.photo.path, pause: Boolean(payload.pause) };
      this.sendSocketNotification("GET_METADATA", { id: this.identifier, photo: payload.photo });
    }
    if (notification === "FAVORITE_UPDATED" && payload.id === this.identifier) {
      if (this.currentPhoto && this.currentPhoto.path === payload.path) {
        this.currentPhoto.isFavorite = payload.isFavorite;
        this.updateFavoriteBadgeDom();
      }
      this.photos.forEach((p) => {
        if (p.path === payload.path) p.isFavorite = payload.isFavorite;
      });
    }
  },

  handleRemoteControl(action) {
    Log.info(`[MMM-ImagesPhotos] Remote control: ${action}`);
    if (action === "pause") {
      this.setPaused(true);
    } else if (action === "resume") {
      this.setPaused(false);
    } else if (action === "toggle-pause") {
      this.setPaused(!this.paused);
    } else if (action === "next") {
      this.advanceNow();
    } else if (action === "prev") {
      this.goPrevNow();
    }
  },

  setPaused(shouldPause) {
    this.paused = Boolean(shouldPause);
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("mmip-paused", this.paused);
    }
    if (this.paused) {
      this.setQrVisible(false);
    }
    this.updatePauseBadge();
    if (this.paused) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    } else {
      this.waitForNextPhotoAndUpdate(1200);
    }
    this.reportCurrentPhoto();
  },

  advanceNow() {
    this.clearFadeTimers();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.nextPhoto) {
      this.prepareNextPhoto();
    }
    this.waitForNextPhotoAndUpdate(0);
  },

  goPrevNow() {
    if (!this.photoHistory || this.photoHistory.length === 0) {
      Log.info(`[MMM-ImagesPhotos] No previous photo in history.`);
      return;
    }
    this.clearFadeTimers();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const prevPhoto = this.photoHistory.pop();
    this.nextPhoto = prevPhoto;
    this.goingBack = true;
    this.triggerDomUpdate();
  },

  getCurrentSeasonMeta() {
    const m = new Date().getMonth() + 1;
    if (m >= 3 && m <= 5) return { icon: "🌸", label: "봄의 추억", cls: "mmip-spot-spring" };
    if (m >= 6 && m <= 8) return { icon: "☀️", label: "여름의 추억", cls: "mmip-spot-summer" };
    if (m >= 9 && m <= 11) return { icon: "🍂", label: "가을의 추억", cls: "mmip-spot-autumn" };
    return { icon: "❄️", label: "겨울의 추억", cls: "mmip-spot-winter" };
  },

  createSpotlightBadges(photoImage) {
    if (!photoImage) return null;
    const container = document.createElement("div");
    container.className = "mmip-spotlight-row";

    if (Array.isArray(photoImage.birthdaySpotlights) && photoImage.birthdaySpotlights.length > 0) {
      photoImage.birthdaySpotlights.forEach((label) => {
        const bEl = document.createElement("div");
        bEl.className = "mmip-spotlight-pill mmip-spot-birthday";
        bEl.textContent = label;
        container.appendChild(bEl);
      });
    }

    if (photoImage.memoryYearsAgo && photoImage.memoryYearsAgo >= 1) {
      const el = document.createElement("div");
      el.className = "mmip-spotlight-pill mmip-spot-today";
      el.textContent = `🎂 ${photoImage.memoryYearsAgo}년 전 오늘`;
      container.appendChild(el);
    } else if (photoImage.nearMemoryYearsAgo && photoImage.nearMemoryYearsAgo >= 1) {
      const el = document.createElement("div");
      el.className = "mmip-spotlight-pill mmip-spot-week";
      el.textContent = `🌸 ${photoImage.nearMemoryYearsAgo}년 전 이맘때`;
      container.appendChild(el);
    }

    if (photoImage.isFavorite) {
      const fav = document.createElement("div");
      fav.className = "mmip-spotlight-pill mmip-spot-fav";
      fav.textContent = "⭐ 즐겨찾기";
      container.appendChild(fav);
    }

    return container.childNodes.length > 0 ? container : null;
  },

  updateFavoriteBadgeDom() {
    if (!this.fg || !this.currentPhoto) return;
    const stack = this.fg.querySelector('.mmip-meta-stack[data-mmip-role="primary"]') || this.fg.querySelector(".mmip-meta-stack");
    if (!stack) return;
    const oldRow = stack.querySelector(".mmip-spotlight-row");
    if (oldRow) oldRow.remove();
    const newRow = this.createSpotlightBadges(this.currentPhoto);
    if (newRow) stack.prepend(newRow);
  },

  applyDisplayState(state) {
    if (typeof state.galleryMode === "boolean") {
      this.galleryMode = state.galleryMode;
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("mmip-gallery-mode", this.galleryMode);
      }
    }
    const prevMode = this.filterMode;
    const prevFolder = this.filterFolder;
    const prevPerson = this.filterPerson;
    if (typeof state.filterMode === "string") {
      this.filterMode = state.filterMode;
    }
    if (typeof state.filterFolder === "string") {
      this.filterFolder = state.filterFolder;
    }
    if (typeof state.filterPerson === "string") {
      this.filterPerson = state.filterPerson;
    }
    if (typeof state.motionStyle === "string" && ["cinematic", "calm", "still"].includes(state.motionStyle)) {
      this.motionStyle = state.motionStyle;
    }
    if (typeof state.transitionMode === "string" && ["black", "crossfade"].includes(state.transitionMode)) {
      this.config.transitionMode = state.transitionMode;
    }
    if (typeof state.updateIntervalMs === "number" && state.updateIntervalMs >= 3000) {
      const prevInterval = this.config.updateInterval;
      this.config.updateInterval = state.updateIntervalMs;
      if (prevInterval !== state.updateIntervalMs && this.loaded && !this.paused && this.currentPhoto) {
        this.waitForNextPhotoAndUpdate(state.updateIntervalMs);
      }
    }
    if (prevMode !== this.filterMode || prevFolder !== this.filterFolder || prevPerson !== this.filterPerson) {
      this.photoDeck = [];
      this.nextPhoto = null;
      if (this.loaded && this.photos.length > 0) {
        this.prepareNextPhoto();
        this.advanceNow();
      }
    }
  },

  applyDimOverlay(brightnessPercent) {
    if (this.isMobileViewer) return;
    if (typeof document === "undefined" || !document.body) return;
    const pct = Math.max(15, Math.min(100, Number(brightnessPercent) || 100));
    let overlay = document.getElementById("mmip-dim-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "mmip-dim-overlay";
      overlay.style.position = "fixed";
      overlay.style.inset = "0";
      overlay.style.backgroundColor = "#000";
      overlay.style.pointerEvents = "none";
      overlay.style.zIndex = "99999";
      overlay.style.transition = "opacity 0.45s ease";
      overlay.style.opacity = "0";
      document.body.appendChild(overlay);
    }
    const dimOpacity = Math.max(0, Math.min(0.85, (100 - pct) / 100));
    overlay.style.opacity = dimOpacity.toFixed(2);
  },

  updatePauseBadge() {
    if (!this.overlayRoot) return;
    if (this.paused) {
      if (!this.pauseBadgeEl) {
        const badge = document.createElement("div");
        badge.className = "mmip-pause-badge";
        badge.textContent = "⏸ 일시정지";
        this.overlayRoot.appendChild(badge);
        this.pauseBadgeEl = badge;
      }
    } else if (this.pauseBadgeEl) {
      this.pauseBadgeEl.remove();
      this.pauseBadgeEl = null;
    }
  },

  reportCurrentPhoto() {
    if (!this.currentPhoto || this.isMobileViewer) return;
    this.sendSocketNotification("CURRENT_PHOTO", {
      id: this.identifier,
      path: this.currentPhoto.path,
      url: this.currentPhoto.url,
      companionPath: this.currentPhoto.companion ? this.currentPhoto.companion.path : null,
      effect: this.currentPhoto.effect || null,
      paused: this.paused
    });
  },

  prepareNextPhoto() {
    if (this.photos.length === 0) return;
    const nextPhoto = this.randomPhoto();
    if (!nextPhoto) {
      if (this.config.debugToConsole) {
        Log.warn(`[MMM-ImagesPhotos] prepareNextPhoto: No photos available after filtering`);
      }
      return;
    }
    const collageMatch = this.pickCollageCompanion(nextPhoto);
    const reqPayload = { id: this.identifier, photo: collageMatch ? collageMatch.primary : nextPhoto };
    if (collageMatch) {
      reqPayload.companion = collageMatch.photo;
      reqPayload.collageLayout = collageMatch.layout;
      if (collageMatch.timeCapsule) {
        reqPayload.timeCapsule = collageMatch.timeCapsule;
      }
    }
    if (this.config.debugToConsole) {
      Log.log(`[MMM-ImagesPhotos] prepareNextPhoto: requesting metadata for: ${reqPayload.photo.path}${collageMatch ? " + " + collageMatch.photo.path : ""}`);
    }
    this.sendSocketNotification("GET_METADATA", reqPayload);
  },

  scheduleUpdate(delay) {
    let nextLoad = this.config.getInterval;
    if (typeof delay !== "undefined" && delay >= 0) {
      nextLoad = delay;
    }
    setTimeout(() => {
      this.getPhotos(false);
    }, nextLoad);
  },

  getFilteredPhotos() {
    let base = this.config.enableVideoPlayback
      ? this.photos
      : this.photos.filter((photo) => !this.isVideo(photo));

    if (this.filterMode === "favorites") {
      const favs = base.filter((p) => p.isFavorite === true);
      if (favs.length > 0) return favs;
    } else if (this.filterMode === "faces") {
      const faced = base.filter((p) => p.hasFaces === true);
      if (faced.length > 0) return faced;
    } else if (this.filterMode === "videos") {
      const vids = this.photos.filter((p) => this.isVideo(p));
      if (vids.length > 0) return vids;
    } else if (this.filterMode === "folder" && this.filterFolder) {
      const prefix = this.filterFolder.split(String.fromCharCode(92)).join("/").replace(/\/+$/, "") + "/";
      const matched = base.filter((p) => p.path.split(String.fromCharCode(92)).join("/").startsWith(prefix));
      if (matched.length > 0) return matched;
    } else if (this.filterMode === "person" && this.filterPerson) {
      const matched = base.filter((p) => Array.isArray(p.personIds) && p.personIds.includes(this.filterPerson));
      if (matched.length > 0) return matched;
    }

    return base;
  },

  buildPhotoDeck(filteredPhotos) {
    const deck = filteredPhotos.slice();

    const seasonalMultiplier = Math.max(1, Math.round(Number(this.config.seasonalWeight) || 3));

    // Apply weights cleanly without over-stacking (today/±7-day memory or birthday = 3x, favorite = +1)
    filteredPhotos.forEach((p) => {
      const isMemoryPhoto = Boolean(
        (p.memoryYearsAgo && p.memoryYearsAgo >= 1) ||
        (p.nearMemoryYearsAgo && p.nearMemoryYearsAgo >= 1) ||
        p.hasBirthday === true
      );
      let extraCopies = isMemoryPhoto ? seasonalMultiplier - 1 : 0;
      if (p.isFavorite === true) {
        extraCopies += 1;
      }
      for (let c = 0; c < extraCopies; c++) {
        deck.push(p);
      }
    });

    // Fisher-Yates shuffle
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = deck[i];
      deck[i] = deck[j];
      deck[j] = tmp;
    }

    // Prevent back-to-back identical photos caused by higher weights
    for (let i = 1; i < deck.length; i++) {
      if (deck[i].path === deck[i - 1].path) {
        for (let k = i + 1; k < deck.length; k++) {
          if (deck[k].path !== deck[i - 1].path) {
            const tmp = deck[i];
            deck[i] = deck[k];
            deck[k] = tmp;
            break;
          }
        }
      }
    }

    // Prioritize up to 2 "On This Day" or "This Week" memory photos near the front
    const memories = deck.filter(
      (p) => (p.memoryYearsAgo && p.memoryYearsAgo >= 1) || (p.nearMemoryYearsAgo && p.nearMemoryYearsAgo >= 1)
    );
    if (memories.length > 0 && deck.length > 3) {
      const seen = new Set();
      const featured = [];
      for (const m of memories) {
        if (!seen.has(m.path)) {
          seen.add(m.path);
          featured.push(m);
          if (featured.length >= 2) break;
        }
      }
      featured.forEach((m, idx) => {
        const pos = deck.indexOf(m);
        if (pos > -1) {
          deck.splice(pos, 1);
          const insertAt = Math.min(idx * 2, deck.length);
          deck.splice(insertAt, 0, m);
        }
      });
    }

    // Avoid immediate back-to-back repeat across deck boundaries
    if (deck.length > 1 && this.lastDrawnPath && deck[0].path === this.lastDrawnPath) {
      const first = deck.shift();
      deck.push(first);
    }

    return deck;
  },

  randomPhoto() {
    const filteredPhotos = this.getFilteredPhotos();
    if (filteredPhotos.length === 0) return null;

    if (this.config.sequential) {
      const photoIndex = (this.lastPhotoIndex + 1) % filteredPhotos.length;
      this.lastPhotoIndex = photoIndex;
      const chosen = filteredPhotos[photoIndex];
      this.lastDrawnPath = chosen.path;
      return chosen;
    }

    if (!this.photoDeck || this.photoDeck.length === 0) {
      this.photoDeck = this.buildPhotoDeck(filteredPhotos);
    }

    const chosen = this.photoDeck.shift();
    this.lastDrawnPath = chosen.path;
    return chosen;
  },

  pickCollageCompanion(primaryPhoto) {
    if (!this.config.enablePortraitCollage || !this.fullscreen) return null;
    if (!primaryPhoto || primaryPhoto.forceSingle || this.isVideo(primaryPhoto)) return null;
    const prob = typeof this.config.collageProbability === "number" ? this.config.collageProbability : 0.5;
    if (Math.random() >= prob) return null;

    const isScreenPortrait = window.innerHeight > window.innerWidth;
    const isPrimaryPortrait = this.isPhotoPortrait(primaryPhoto);

    // 세로 모니터(1080x1920) -> 가로 사진 2장을 상하 2단 콜라주
    // 가로 모니터(1920x1080) -> 세로 사진 2장을 좌우 2열 콜라주
    const needPortraitPair = !isScreenPortrait;
    if (isPrimaryPortrait !== needPortraitPair) return null;

    if (this.photoDeck && this.photoDeck.length > 0) {
      const layout = isScreenPortrait ? "vertical" : "horizontal";

      // Growth Time-Capsule Collage ("Then & Now"): pair same named person across >= 2 years apart
      const tcProb = typeof this.config.timeCapsuleProbability === "number" ? this.config.timeCapsuleProbability : 0.35;
      const primaryNames = Array.isArray(primaryPhoto.personNames) ? primaryPhoto.personNames : [];
      if (primaryNames.length > 0 && primaryPhoto.dateYear && Math.random() < tcProb) {
        let bestIdx = -1;
        let bestGap = 1;
        let bestName = "";
        for (let i = 0; i < this.photoDeck.length; i++) {
          const cand = this.photoDeck[i];
          if (
            cand.path === primaryPhoto.path ||
            this.isVideo(cand) ||
            typeof cand.isPortrait !== "boolean" ||
            cand.isPortrait !== needPortraitPair ||
            !cand.dateYear ||
            !Array.isArray(cand.personNames)
          ) {
            continue;
          }
          const sharedName = primaryNames.find((n) => cand.personNames.includes(n));
          if (!sharedName) continue;
          const gap = Math.abs(cand.dateYear - primaryPhoto.dateYear);
          if (gap >= 2 && gap > bestGap) {
            bestGap = gap;
            bestIdx = i;
            bestName = sharedName;
          }
        }
        if (bestIdx !== -1) {
          const other = this.photoDeck.splice(bestIdx, 1)[0];
          // Always show older photo first (top), newer photo second (bottom)
          const older = primaryPhoto.dateYear <= other.dateYear ? primaryPhoto : other;
          const newer = primaryPhoto.dateYear <= other.dateYear ? other : primaryPhoto;
          return {
            primary: older,
            photo: newer,
            layout,
            timeCapsule: {
              personName: bestName,
              fromYear: older.dateYear,
              toYear: newer.dateYear,
              yearsDiff: newer.dateYear - older.dateYear
            }
          };
        }
      }

      const idx = this.photoDeck.findIndex(
        (p) =>
          p.path !== primaryPhoto.path &&
          !this.isVideo(p) &&
          typeof p.isPortrait === "boolean" &&
          p.isPortrait === needPortraitPair
      );
      if (idx !== -1) {
        return {
          primary: primaryPhoto,
          photo: this.photoDeck.splice(idx, 1)[0],
          layout
        };
      }
    }
    return null;
  },

  isPhotoPortrait(photoImage) {
    if (photoImage.face && photoImage.face.width && photoImage.face.height) {
      return photoImage.face.height > photoImage.face.width;
    }
    if (photoImage.exif && photoImage.exif.tags) {
      const t = photoImage.exif.tags;
      const w = t.ImageWidth || t.ExifImageWidth;
      const h = t.ImageHeight || t.ExifImageHeight;
      if (w && h) {
        const orientation = t.Orientation || 1;
        const rotated = orientation >= 5 && orientation <= 8;
        return rotated ? w > h : h > w;
      }
    }
    return photoImage.isPortrait === true;
  },

  scaleImage(srcwidth, srcheight, targetwidth, targetheight, fLetterBox) {
    const result = { width: 0, height: 0, fScaleToTargetWidth: true };
    if (srcwidth <= 0 || srcheight <= 0 || targetwidth <= 0 || targetheight <= 0) {
      return result;
    }

    const scaleX1 = targetwidth;
    const scaleY1 = (srcheight * targetwidth) / srcwidth;
    const scaleX2 = (srcwidth * targetheight) / srcheight;
    const scaleY2 = targetheight;

    let fScaleOnWidth = scaleX2 > targetwidth;
    fScaleOnWidth = fScaleOnWidth ? fLetterBox : !fLetterBox;

    if (fScaleOnWidth) {
      result.width = Math.floor(scaleX1);
      result.height = Math.floor(scaleY1);
      result.fScaleToTargetWidth = true;
    } else {
      result.width = Math.floor(scaleX2);
      result.height = Math.floor(scaleY2);
      result.fScaleToTargetWidth = false;
    }
    result.targetleft = Math.floor((targetwidth - result.width) / 2);
    result.targettop = Math.floor((targetheight - result.height) / 2);
    return result;
  },

  computeAverageColor(imageEl) {
    try {
      const sampleSize = 40;
      const canvas = document.createElement("canvas");
      canvas.width = sampleSize;
      canvas.height = sampleSize;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(imageEl, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let r = 0, g = 0, b = 0, count = 0;
      const stride = 4 * 3;
      for (let i = 0; i < data.length; i += stride) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        count++;
      }
      if (count === 0) return null;
      return `rgb(${Math.round(r / count)}, ${Math.round(g / count)}, ${Math.round(b / count)})`;
    } catch (e) {
      return null;
    }
  },

  triggerDomUpdate() {
    const speed = this.fullscreen ? 0 : this.config.animationSpeed;
    this.updateDom(speed);
  },

  waitForNextPhotoAndUpdate(delayMs = 0) {
    const self = this;
    const checkInterval = 300;
    const maxWait = 15000;
    let elapsed = 0;

    const attempt = () => {
      if (self.suspended || self.paused) return;
      if (self.nextPhoto) {
        self.triggerDomUpdate();
      } else if (elapsed >= maxWait) {
        self.triggerDomUpdate();
      } else {
        elapsed += checkInterval;
        self.timer = setTimeout(attempt, checkInterval);
      }
    };

    if (self.timer) clearTimeout(self.timer);
    if (!self.paused) {
      self.timer = setTimeout(attempt, delayMs);
    }
  },

  createQrCodeNode() {
    if (!this.config.showUploadQrCode) return null;

    let finalUrl = this.config.uploadUrl;
    if (!finalUrl && this.serverIp) {
      finalUrl = `http://${this.serverIp}:${this.config.uploadPort}`;
    }
    if (!finalUrl) return null;

    const qrBase = this.serverIp
      ? `http://${this.serverIp}:${this.config.uploadPort}`
      : `http://127.0.0.1:${this.config.uploadPort}`;

    const qrWrapper = document.createElement("div");
    qrWrapper.className = "mmip-qr-code";
    qrWrapper.style.position = "absolute";
    qrWrapper.style.zIndex = 100;
    qrWrapper.style.padding = "10px";
    qrWrapper.style.backgroundColor = "rgba(0, 0, 0, 0.52)";
    qrWrapper.style.borderRadius = "12px";

    if (this.config.qrCodePosition.includes("bottom")) qrWrapper.style.bottom = "20px";
    if (this.config.qrCodePosition.includes("top")) qrWrapper.style.top = "20px";
    if (this.config.qrCodePosition.includes("left")) qrWrapper.style.left = "20px";
    if (this.config.qrCodePosition.includes("right")) qrWrapper.style.right = "20px";

    const qrImg = document.createElement("img");
    qrImg.src = `${qrBase}/qr?data=${encodeURIComponent(finalUrl)}`;
    qrImg.style.width = "100px";
    qrImg.style.height = "100px";
    qrImg.style.display = "block";
    qrImg.style.borderRadius = "6px";
    qrImg.style.backgroundColor = "#fff";

    const text = document.createElement("div");
    text.innerHTML = "📸 사진 업로드";
    text.style.color = "white";
    text.style.fontSize = "14px";
    text.style.textAlign = "center";
    text.style.marginTop = "8px";
    text.style.fontWeight = "bold";

    qrWrapper.appendChild(qrImg);
    qrWrapper.appendChild(text);
    return qrWrapper;
  },

  ensureQrCodeOverlay() {
    if (this.isMobileViewer || !this.overlayRoot || this.qrRendered) return;
    const qrNode = this.createQrCodeNode();
    if (qrNode) {
      this.overlayRoot.appendChild(qrNode);
      this.qrRendered = true;
    }
  },

  setQrVisible(visible) {
    const show = Boolean(visible) && !this.paused;
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("mmip-transitioning", show);
    }
    if (!this.overlayRoot) return;
    const qr = this.overlayRoot.querySelector(".mmip-qr-code");
    if (!qr) return;
    if (show && this.config.qrCodePosition && this.config.qrCodePosition.includes("bottom")) {
      const newsEl = document.querySelector(".region.bottom.bar .module.newsfeed");
      const offset = newsEl && newsEl.offsetHeight > 0 ? newsEl.offsetHeight + 28 : 20;
      qr.style.bottom = `${offset}px`;
    }
    qr.classList.toggle("mmip-qr-visible", show);
  },

  clearFadeTimers() {
    if (Array.isArray(this.fadeTimers)) {
      this.fadeTimers.forEach((id) => clearTimeout(id));
      this.fadeTimers = [];
    }
  },

  scheduleFadeTimer(fn, delay) {
    const id = setTimeout(() => {
      this.fadeTimers = this.fadeTimers.filter((t) => t !== id);
      fn();
    }, delay);
    this.fadeTimers.push(id);
    return id;
  },

  cleanupFaceStyles() {
    if (typeof document === "undefined" || !document.head) return;
    document.head.querySelectorAll("style[data-mmip-face-style=true]").forEach((el) => {
      el.remove();
    });
  },

  handleVideoPlayback(video, photoImage, prevLayer) {
    const self = this;
    const displayDuration = this.config.updateInterval * this.config.videoPlaybackMultiplier;
    const fadeDuration = this.transitionDefaults.fadeDuration;
    let videoLoadTimeout = null;
    let isVideoFailed = false;

    const handleVideoFailure = (reason = "Unknown error") => {
      if (isVideoFailed) return;
      isVideoFailed = true;
      if (videoLoadTimeout) clearTimeout(videoLoadTimeout);
      if (self.timer) clearTimeout(self.timer);
      Log.warn(`[MMM-ImagesPhotos] Video playback failed for ${photoImage.url}: ${reason}`);
      self.nextPhoto = null;
      self.prepareNextPhoto();
      self.waitForNextPhotoAndUpdate(self.config.retryDelay);
    };

    videoLoadTimeout = setTimeout(() => {
      if (!isVideoFailed && video.readyState < 2) {
        handleVideoFailure("Video load timeout");
      }
    }, 10000);

    video.onloadeddata = () => {
      if (isVideoFailed) return;
      if (videoLoadTimeout) clearTimeout(videoLoadTimeout);

      const videoDuration = video.duration * 1000;
      if (videoDuration < displayDuration) {
        video.loop = true;
      } else if (videoDuration > displayDuration) {
        video.loop = false;
        const maxStartTime = video.duration - (displayDuration / 1000);
        video.currentTime = Math.random() * maxStartTime;
      } else {
        video.loop = false;
      }

      video.play().catch((err) => handleVideoFailure(`Play error: ${err.message}`));

      const layer = video.parentElement;
      if (layer) {
        layer.style.transition = `opacity ${fadeDuration}ms ease-in-out`;
        layer.style.opacity = 1;
      }
      if (self.config.transitionMode === "crossfade") {
        self.setQrVisible(true);
        self.scheduleFadeTimer(() => {
          self.setQrVisible(false);
        }, Math.max(400, Math.round(fadeDuration * 0.6)));
      } else {
        self.setQrVisible(false);
      }
      if (prevLayer) {
        self.scheduleFadeTimer(() => {
          while (prevLayer.firstChild) prevLayer.removeChild(prevLayer.firstChild);
          prevLayer.style.opacity = 0;
        }, fadeDuration + 150);
      }

      if (self.timer) clearTimeout(self.timer);
      if (!self.paused) {
        self.timer = setTimeout(() => {
          if (self.config.transitionMode !== "crossfade" && layer) {
            layer.style.transition = `opacity ${fadeDuration}ms ease-in-out`;
            layer.style.opacity = 0;
            self.scheduleFadeTimer(() => self.setQrVisible(true), Math.round(fadeDuration * 0.5));
            self.waitForNextPhotoAndUpdate(fadeDuration);
          } else {
            self.waitForNextPhotoAndUpdate(0);
          }
        }, displayDuration);
      }
    };

    video.onerror = (evt) => {
      const error = evt.target.error;
      const reason = error ? `MediaError code ${error.code}` : "Unknown error";
      handleVideoFailure(reason);
    };

    video.src = photoImage.url;
  },

  animateTransition(imgEl, container, prevLayer = null) {
    const self = this;
    const cfg = self.config || {};
    const defs = self.transitionDefaults || {};

    const displayDuration = cfg.updateInterval || defs.displayDuration;
    const blackDuration = cfg.blackDuration || defs.blackDuration;
    const fadeDuration = cfg.fadeDuration || defs.fadeDuration;
    const easing = cfg.transitionEasing || defs.easing;
    const isCrossfade = self.fullscreen && cfg.transitionMode === "crossfade";

    const fgContainer = imgEl.closest ? imgEl.closest(".mmip-foreground") : imgEl.parentElement;
    const mainContainer = self.fullscreen ? self.bk : container;
    if (mainContainer) {
      mainContainer.style.backgroundColor = "black";
    }

    self.clearFadeTimers();
    if (self.timer) clearTimeout(self.timer);

    const avg = self.computeAverageColor(imgEl);

    if (isCrossfade && fgContainer) {
      fgContainer.style.backgroundColor = avg || "black";
      fgContainer.style.opacity = 0;
      void fgContainer.offsetWidth;
      fgContainer.style.transition = `opacity ${fadeDuration}ms ${easing}`;

      // Smoothly crossfade new layer over previous layer (QR visible only while crossfading)
      self.setQrVisible(true);
      self.scheduleFadeTimer(() => {
        fgContainer.style.opacity = 1;
      }, 50);
      self.scheduleFadeTimer(() => {
        self.setQrVisible(false);
      }, Math.max(400, Math.round(fadeDuration * 0.6)));

      if (prevLayer) {
        self.scheduleFadeTimer(() => {
          while (prevLayer.firstChild) prevLayer.removeChild(prevLayer.firstChild);
          prevLayer.style.transition = "none";
          prevLayer.style.opacity = 0;
        }, fadeDuration + 250);
      }

      self.waitForNextPhotoAndUpdate(fadeDuration + displayDuration);
      return;
    }

    // Classic black -> smooth fade-in -> display -> smooth fade-out mode
    const nextUpdateDelay = blackDuration + fadeDuration + displayDuration + fadeDuration;
    self.waitForNextPhotoAndUpdate(nextUpdateDelay);

    if (fgContainer) {
      fgContainer.style.backgroundColor = avg || "black";
      fgContainer.style.opacity = 0;
      void fgContainer.offsetWidth;
      fgContainer.style.transition = `opacity ${fadeDuration}ms ${easing}`;

      self.setQrVisible(true);
      self.scheduleFadeTimer(() => {
        fgContainer.style.opacity = 1;
        self.setQrVisible(false);
      }, blackDuration);

      self.scheduleFadeTimer(() => {
        fgContainer.style.opacity = 0;
      }, blackDuration + fadeDuration + displayDuration);

      self.scheduleFadeTimer(() => {
        self.setQrVisible(true);
      }, blackDuration + fadeDuration + displayDuration + Math.round(fadeDuration * 0.5));
    }
  },

  suspend() {
    this.suspended = true;
    this.clearFadeTimers();
    this.cleanupFaceStyles();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  },

  resume() {
    this.suspended = false;
    if (!this.paused) {
      this.triggerDomUpdate();
    }
  },

  getDom() {
    if (!this.nextPhoto && this.loaded) {
      if (this.wrapper && this.fullscreen) {
        return this.wrapper;
      }
      const wrapper = document.createElement("div");
      if (this.config.debugToConsole) {
        wrapper.innerText = "Preparing next photo...";
      }
      return wrapper;
    }

    if (!this.nextPhoto && !this.loaded) {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = this.translate("LOADING");
      wrapper.className = "dimmed light small";
      return wrapper;
    }

    this.clearFadeTimers();
    this.cleanupFaceStyles();

    if (!this.goingBack && this.currentPhoto) {
      this.photoHistory.push(JSON.parse(JSON.stringify(this.currentPhoto)));
      if (this.photoHistory.length > 25) {
        this.photoHistory.shift();
      }
    }
    this.goingBack = false;

    this.currentPhoto = JSON.parse(JSON.stringify(this.nextPhoto));
    this.nextPhoto = null;

    this.prepareNextPhoto();

    if (this.fullscreen) {
      return this.getDomFS();
    }
    return this.getDomnotFS();
  },

  getPriorityFaces(photoImage) {
    if (!photoImage) return [];
    // Prefer named family members' faces (ignoring background strangers/passersby)
    if (Array.isArray(photoImage.familyFaces) && photoImage.familyFaces.length > 0) {
      return photoImage.familyFaces;
    }
    if (photoImage.face && Array.isArray(photoImage.face.faces) && photoImage.face.faces.length > 0) {
      return photoImage.face.faces;
    }
    return [];
  },

  computeFaceObjectPosition(photoImage) {
    if (!photoImage || !photoImage.face) return null;
    const { width, height } = photoImage.face;
    const faces = this.getPriorityFaces(photoImage);
    if (!width || !height || faces.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    faces.forEach((f) => {
      if (typeof f.x !== "number" || typeof f.y !== "number") return;
      const fx2 = f.x + (f.w || 0);
      const fy2 = f.y + (f.h || 0);
      if (f.x < minX) minX = f.x;
      if (f.y < minY) minY = f.y;
      if (fx2 > maxX) maxX = fx2;
      if (fy2 > maxY) maxY = fy2;
    });
    if (!isFinite(minX) || !isFinite(minY)) return null;

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2 - (maxY - minY) * 0.1;
    const pctX = Math.max(10, Math.min(90, Math.round((cx / width) * 100)));
    const pctY = Math.max(5, Math.min(85, Math.round((cy / height) * 100)));
    return `${pctX}% ${pctY}%`;
  },

  computeLandscapeFaceCrop(photoImage, tw, th) {
    if (!photoImage || !photoImage.face || this.config.faceDetection === false) return null;
    if (!(th > tw)) return null; // Portrait screen only
    const { width, height } = photoImage.face;
    const faces = this.getPriorityFaces(photoImage);
    if (!width || !height || width <= height || faces.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    faces.forEach((f) => {
      if (typeof f.x !== "number" || typeof f.y !== "number") return;
      const fx2 = f.x + (f.w || 0);
      const fy2 = f.y + (f.h || 0);
      if (f.x < minX) minX = f.x;
      if (f.y < minY) minY = f.y;
      if (fx2 > maxX) maxX = fx2;
      if (fy2 > maxY) maxY = fy2;
    });
    if (!isFinite(minX) || !isFinite(minY)) return null;

    const faceSpanX = Math.max(0.05, (maxX - minX) / width);
    const cxRatio = (minX + maxX) / (2 * width);
    const cyRatio = (minY + maxY) / (2 * height);

    // Keep all faces comfortably inside 64% of visible screen width; cap zoom at 1.95x
    const fillScale = (th / tw) / (height / width);
    const maxZoomByFaces = 0.64 / Math.max(faceSpanX, 0.22);
    const zoom = Math.min(fillScale, maxZoomByFaces, 1.95);
    if (zoom < 1.3) return null; // Wide group shot -> keep full frame so nobody is cut off

    const pctX = Math.max(10, Math.min(90, Math.round(cxRatio * 100)));
    const pctY = Math.max(10, Math.min(85, Math.round((cyRatio - 0.04) * 100)));
    return {
      zoom,
      cxRatio,
      cyRatio,
      transformOrigin: `${pctX}% ${pctY}%`
    };
  },

  isVideo(photo) {
    const videoExtensions = ["mp4", "webm", "ogg", "mov"];
    const url = photo.url.toLowerCase();
    return videoExtensions.some((ext) => url.endsWith(`.${ext}`));
  },

  getMotionTiming() {
    const cfg = this.config || {};
    const defs = this.transitionDefaults || {};
    const displayMs = cfg.updateInterval || defs.displayDuration || 9000;
    const fadeMs = cfg.fadeDuration || defs.fadeDuration || 1500;
    const isCrossfade = this.fullscreen && cfg.transitionMode === "crossfade";
    const blackMs = isCrossfade ? 0 : (cfg.blackDuration || defs.blackDuration || 1000);
    const totalSec = Math.max(10, (displayMs + fadeMs * 2) / 1000).toFixed(2) + "s";
    const delaySec = (blackMs / 1000).toFixed(2) + "s";
    return { duration: totalSec, delay: delaySec };
  },

  pickRegularEffect(photoImage = null) {
    const timing = this.getMotionTiming();
    const style = this.motionStyle || "cinematic";
    const mk = (cls, origin = null) => ({
      effectClass: cls,
      duration: timing.duration,
      delay: timing.delay,
      transformOrigin: origin,
      label: cls === "ip-still" ? "ip-still" : `${cls} ${timing.duration}`
    });
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

    if (style === "still") {
      return mk("ip-still");
    }

    const faceOrigin = photoImage ? this.computeFaceObjectPosition(photoImage) : null;
    const allowFaceZoom = this.config.faceDetection !== false && this.config.imageEffects.includes("ip-face-zoom");
    const hasFace = Boolean(faceOrigin && allowFaceZoom);

    if (style === "calm") {
      if (Math.random() < 0.6) return mk("ip-still");
      if (hasFace && Math.random() < 0.65) {
        return mk(Math.random() < 0.6 ? "ip-face-zoom-in" : "ip-face-zoom-out", faceOrigin);
      }
      return mk(pick(["ip-zoom", "ip-zoom-out"]), faceOrigin);
    }

    // Option 3 Smart Weights (cinematic default):
    // Portrait/Face photos: Still 15% | Face Zoom 55% | Straight Pan 20% | Zoom+Pan 10% (No diagonal)
    // Landscape/No-face photos: Still 10% | Zoom 35% | Straight Pan 35% | Diagonal Pan 20%
    const r = Math.random();
    const straightPans = ["ip-panleft", "ip-panright", "ip-panup", "ip-pandown"];
    const zoomPans = ["ip-zoom-panleft", "ip-zoom-panright", "ip-zoom-panup", "ip-zoom-pandown"];
    const diagPans = ["ip-pan-diag-tl-br", "ip-pan-diag-tr-bl", "ip-pan-diag-bl-tr", "ip-pan-diag-br-tl"];

    if (hasFace) {
      if (r < 0.15) return mk("ip-still");
      if (r < 0.70) {
        return mk(Math.random() < 0.6 ? "ip-face-zoom-in" : "ip-face-zoom-out", faceOrigin);
      }
      if (r < 0.90) return mk(pick(straightPans));
      return mk(pick(zoomPans), faceOrigin);
    }

    if (r < 0.10) return mk("ip-still");
    if (r < 0.45) return mk(Math.random() < 0.6 ? "ip-zoom" : "ip-zoom-out");
    if (r < 0.80) return mk(pick(straightPans));
    return mk(pick(diagPans));
  },

  pickCollageEffectPair(photoA, photoB) {
    const timing = this.getMotionTiming();
    const style = this.motionStyle || "cinematic";
    const mk = (cls, origin) => ({
      effectClass: cls,
      duration: timing.duration,
      delay: timing.delay,
      transformOrigin: origin || null,
      label: cls === "ip-still" ? "ip-still" : `${cls} ${timing.duration}`
    });

    if (style === "still") {
      return [mk("ip-still"), mk("ip-still")];
    }

    const faceA = this.computeFaceObjectPosition(photoA);
    const faceB = this.computeFaceObjectPosition(photoB);
    const r = Math.random();

    if (style === "calm") {
      // Calm collage: Still+Still 55% | Focus+Still 27% | Opposing Zoom 18%
      if (r < 0.55) return [mk("ip-still"), mk("ip-still")];
      if (r < 0.82) {
        const focusA = mk(faceA ? "ip-face-zoom-in" : "ip-zoom", faceA);
        const focusB = mk(faceB ? "ip-face-zoom-in" : "ip-zoom", faceB);
        return Math.random() < 0.5 ? [focusA, mk("ip-still")] : [mk("ip-still"), focusB];
      }
      const inA = faceA ? "ip-face-zoom-in" : "ip-zoom";
      const outB = faceB ? "ip-face-zoom-out" : "ip-zoom-out";
      const inB = faceB ? "ip-face-zoom-in" : "ip-zoom";
      const outA = faceA ? "ip-face-zoom-out" : "ip-zoom-out";
      return Math.random() < 0.5 ? [mk(inA, faceA), mk(outB, faceB)] : [mk(outA, faceA), mk(inB, faceB)];
    }

    // Balanced gallery collage (cinematic):
    // Still+Still 15% | Focus+Still 40% | Opposing Zoom 30% | Shared Pan 15%
    if (r < 0.15) {
      return [mk("ip-still"), mk("ip-still")];
    }

    if (r < 0.55) {
      const focusA = mk(faceA ? "ip-face-zoom-in" : "ip-zoom", faceA);
      const focusB = mk(faceB ? "ip-face-zoom-in" : "ip-zoom", faceB);
      return Math.random() < 0.5 ? [focusA, mk("ip-still")] : [mk("ip-still"), focusB];
    }

    if (r < 0.85) {
      const inA = faceA ? "ip-face-zoom-in" : "ip-zoom";
      const outB = faceB ? "ip-face-zoom-out" : "ip-zoom-out";
      const inB = faceB ? "ip-face-zoom-in" : "ip-zoom";
      const outA = faceA ? "ip-face-zoom-out" : "ip-zoom-out";
      return Math.random() < 0.5 ? [mk(inA, faceA), mk(outB, faceB)] : [mk(outA, faceA), mk(inB, faceB)];
    }

    const sharedDir = Math.random() < 0.5 ? "ip-panright" : "ip-panleft";
    return [mk(sharedDir), mk(sharedDir)];
  },

  createExifWrapper(photoImage, options = {}) {
    if (!this.config.showExif || !photoImage) return null;

    const stack = document.createElement("div");
    stack.className = options.compact ? "mmip-meta-stack mmip-meta-compact" : "mmip-meta-stack";

    const spotlight = this.createSpotlightBadges(photoImage);
    if (spotlight) {
      stack.appendChild(spotlight);
    }

    const exifWrapper = document.createElement("div");
    exifWrapper.className = "exif-info";
    const infoParts = [];
    const tags = photoImage.exif && photoImage.exif.tags ? photoImage.exif.tags : null;

    let hasExifDate = false;
    if (tags) {
      const timestamp = tags.DateTimeOriginal;
      if (timestamp && typeof timestamp === "number") {
        const dateObj = new Date(timestamp * 1000);
        const year = dateObj.getUTCFullYear();
        const month = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
        const day = String(dateObj.getUTCDate()).padStart(2, "0");
        const hour = String(dateObj.getUTCHours()).padStart(2, "0");
        const minute = String(dateObj.getUTCMinutes()).padStart(2, "0");
        infoParts.push(`🗓️ ${year}-${month}-${day} ${hour}:${minute}`);
        hasExifDate = true;
      }
    }
    if (!hasExifDate && photoImage.dateStr) {
      infoParts.push(`🗓️ ${photoImage.dateStr}`);
    }
    if (photoImage.location) {
      infoParts.push(`📍 ${photoImage.location}`);
    }
    const namedPeople = Array.isArray(photoImage.personDisplayLabels) && photoImage.personDisplayLabels.length > 0
      ? photoImage.personDisplayLabels.filter(Boolean)
      : (Array.isArray(photoImage.personNames) ? photoImage.personNames.filter(Boolean) : []);
    if (namedPeople.length > 0) {
      infoParts.push(`👤 ${namedPeople.join(", ")}`);
    }
    if (tags && tags.Model) {
      infoParts.push(`📷 ${tags.Model}`);
    }
    if (tags) {
      const photoParamParts = [];
      if (tags.FocalLength) photoParamParts.push(`${tags.FocalLength}mm`);
      if (tags.FNumber) photoParamParts.push(`f/${tags.FNumber.toFixed(1)}`);
      if (tags.ExposureTime) {
        const exposureTime = tags.ExposureTime;
        photoParamParts.push(exposureTime < 1 ? `1/${Math.round(1 / exposureTime)}s` : `${exposureTime}s`);
      }
      if (tags.ISO) photoParamParts.push(`ISO ${tags.ISO}`);
      if (photoParamParts.length > 0) {
        infoParts.push(`⚙️ ${photoParamParts.join(" ")}`);
      }
    }

    const effectLabel = photoImage.effect || "still";
    const faceCount = photoImage.face && typeof photoImage.face.count === "number" ? photoImage.face.count : 0;
    let effectString = `✨ ${effectLabel}`;
    if (namedPeople.length === 0 && faceCount > 0) {
      effectString += ` (${faceCount}👤)`;
    }
    infoParts.push(effectString);

    if (infoParts.length > 0) {
      exifWrapper.innerHTML = infoParts.join("<br>");
      stack.appendChild(exifWrapper);
    }
    return stack.childNodes.length > 0 ? stack : null;
  },

  getDomnotFS() {
    const self = this;
    const wrapper = document.createElement("div");
    wrapper.style.position = "relative";
    wrapper.style.width = "100%";
    wrapper.style.height = "100%";
    wrapper.style.overflow = "hidden";
    const photoImage = this.currentPhoto;

    if (photoImage) {
      const fg = document.createElement("div");
      fg.className = "mmip-foreground";
      fg.style.opacity = 0;
      fg.style.backgroundColor = "black";
      wrapper.appendChild(fg);

      if (this.isVideo(photoImage)) {
        const video = document.createElement("video");
        video.className = "mmip-video";
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "true");
        video.preload = "auto";
        video.style.opacity = this.config.opacity;
        this.handleVideoPlayback(video, photoImage, null);
        fg.appendChild(video);
        photoImage.effect = "video";
      } else {
        const img = document.createElement("img");
        img.id = "mmm-images-photos";
        img.style.maxWidth = this.config.maxWidth;
        img.style.maxHeight = this.config.maxHeight;
        img.style.opacity = this.config.opacity;

        let finalEffect = "";
        let isFaceZoom = false;
        if (this.config.faceDetection && this.config.imageEffects.includes("ip-face-zoom") && photoImage.face && photoImage.face.faces && photoImage.face.faces.length > 0) {
          if (Math.random() < 0.4) isFaceZoom = true;
        }

        if (isFaceZoom) {
          const faces = photoImage.face.faces;
          const face = faces[Math.floor(Math.random() * faces.length)];
          const zoomIn = Math.random() < 0.5;
          const fx_perc = (face.x + face.w / 2) / photoImage.face.width;
          const fy_perc = (face.y + face.h / 2) / photoImage.face.height;
          if (zoomIn) {
            const S = 1.15;
            const Tx = Math.max(-15, Math.min(15, (0 - S * (fx_perc - 0.5)) * 100));
            const Ty = Math.max(-15, Math.min(15, (-0.2 - S * (fy_perc - 0.5)) * 100));
            const duration = (20 + Math.random() * 20).toFixed(2);
            const keyframeName = `face-pan-zoom-${Date.now()}`;
            const styleEl = document.createElement("style");
            styleEl.setAttribute("data-mmip-face-style", "true");
            styleEl.innerHTML = `@keyframes ${keyframeName} { 0% { transform: translate(0%, 0%) scale(var(--base-scale)); } 100% { transform: translate(${Tx}%, ${Ty}%) scale(calc(var(--base-scale) * ${S})); } }`;
            document.head.appendChild(styleEl);
            img.style.animation = `${keyframeName} ${duration}s ease-in-out both`;
            finalEffect = "ip-face-pan-zoom-in";
          } else {
            img.style.transformOrigin = `${fx_perc * 100}% ${fy_perc * 100}%`;
            img.className = "bgimage mmip-bgimage ip-face-zoom-out";
            const randomDuration = (20 + Math.random() * 20).toFixed(2) + "s";
            img.style.animationDuration = randomDuration;
            finalEffect = `ip-face-zoom-out ${randomDuration}`;
          }
        } else {
          const picked = this.pickRegularEffect();
          img.className = `bgimage mmip-bgimage ${picked.effectClass}`;
          img.style.animationDuration = picked.duration;
          finalEffect = picked.label;
        }

        img.classList.add(this.isPhotoPortrait(photoImage) ? "portrait" : "landscape");
        photoImage.effect = finalEffect;

        img.onerror = (evt) => {
          Log.error("MMM-ImagesPhotos image load failed", evt.currentTarget.src);
          setTimeout(() => self.updateDom(), self.config.retryDelay);
        };
        img.onload = (evt) => {
          try { self.animateTransition(evt.currentTarget, wrapper, null); } catch (e) { Log.warn(self.name, e); }
        };
        try { img.crossOrigin = "Anonymous"; } catch (e) {}

        fg.appendChild(img);
        img.src = photoImage.url;

        if (this.config.showExif) {
          const exifWrapper = this.createExifWrapper(photoImage);
          if (exifWrapper) fg.appendChild(exifWrapper);
        }
      }

      const qrNode = this.createQrCodeNode();
      if (qrNode) fg.appendChild(qrNode);
      this.reportCurrentPhoto();
    }
    return wrapper;
  },

  getDomFS() {
    const self = this;
    if (this.wrapper === null) {
      this.wrapper = document.createElement("div");
      this.bk = document.createElement("div");
      this.bk.className = "bgimagefs";
      this.wrapper.appendChild(this.bk);

      const fg0 = document.createElement("div");
      fg0.className = "mmip-foreground mmip-layer-under";
      fg0.style.opacity = 0;
      const fg1 = document.createElement("div");
      fg1.className = "mmip-foreground mmip-layer-over";
      fg1.style.opacity = 0;

      this.wrapper.appendChild(fg0);
      this.wrapper.appendChild(fg1);
      this.fgLayers = [fg0, fg1];
      this.activeLayerIdx = 0;

      this.overlayRoot = document.createElement("div");
      this.overlayRoot.className = "mmip-overlay-root";
      this.wrapper.appendChild(this.overlayRoot);
      this.qrRendered = false;
    }

    this.ensureQrCodeOverlay();
    this.updatePauseBadge();

    if (this.config.fill === true) {
      this.bk.style.filter = `blur(${this.config.blur}px)`;
      this.bk.style["-webkit-filter"] = `blur(${this.config.blur}px)`;
    } else {
      this.bk.style.backgroundColor = "black";
    }

    const photoImage = this.currentPhoto;
    if (this.photos.length && photoImage) {
      const isCrossfade = this.config.transitionMode === "crossfade";
      const prevLayer = isCrossfade ? this.fgLayers[this.activeLayerIdx] : null;
      const nextLayerIdx = isCrossfade ? 1 - this.activeLayerIdx : 0;
      const targetLayer = this.fgLayers[nextLayerIdx];
      this.activeLayerIdx = nextLayerIdx;
      this.fg = targetLayer;

      if (prevLayer) {
        prevLayer.classList.remove("mmip-layer-over");
        prevLayer.classList.add("mmip-layer-under");
      }
      targetLayer.classList.remove("mmip-layer-under");
      targetLayer.classList.add("mmip-layer-over");

      while (targetLayer.firstChild) {
        targetLayer.removeChild(targetLayer.firstChild);
      }
      targetLayer.style.transition = "none";
      targetLayer.style.opacity = 0;

      if (this.isVideo(photoImage)) {
        const video = document.createElement("video");
        video.className = "mmip-video";
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "true");
        video.preload = "auto";
        video.style.opacity = this.config.opacity;
        this.handleVideoPlayback(video, photoImage, prevLayer);
        targetLayer.appendChild(video);
        photoImage.effect = "video-fs";
        if (this.config.fill === true) {
          this.bk.style.backgroundImage = "";
          this.bk.style.backgroundColor = "black";
        }
      } else {
        const isCollage = !photoImage.forceSingle && Boolean(photoImage.companion && photoImage.collageLayout);

        if (isCollage) {
          // --- ORIENTATION-AWARE 2-UP COLLAGE (with full per-cell EXIF/location/face metadata) ---
          const companion = photoImage.companion;
          const layout = photoImage.collageLayout;
          const grid = document.createElement("div");
          grid.className = `mmip-collage-grid mmip-collage-${layout}`;

          const pairEffects = this.pickCollageEffectPair(photoImage, companion);
          const pair = [photoImage, companion];
          let loadedCount = 0;
          let firstImgEl = null;

          pair.forEach((item, idx) => {
            const cell = document.createElement("div");
            cell.className = "mmip-collage-cell";
            const img = document.createElement("img");
            const eff = pairEffects[idx];
            item.effect = eff.label;
            const orientCls = layout === "vertical" ? "landscape" : "portrait";
            img.className = `bgimage mmip-bgimage mmip-collage-img ${orientCls} ${eff.effectClass}`;
            img.style.animationDuration = eff.duration;
            img.style.animationDelay = eff.delay;
            if (eff.transformOrigin) {
              img.style.transformOrigin = eff.transformOrigin;
            }
            img.style.opacity = self.config.opacity;
            const smartPos = self.computeFaceObjectPosition(item);
            if (smartPos) {
              img.style.objectPosition = smartPos;
            }
            try { img.crossOrigin = "Anonymous"; } catch (e) {}

            img.onload = () => {
              if (!firstImgEl) firstImgEl = img;
              loadedCount++;
              if (loadedCount === 2) {
                try { self.animateTransition(firstImgEl, self.bk, prevLayer); } catch (e) { Log.warn(self.name, e); }
              }
            };
            img.onerror = () => {
              loadedCount++;
              if (loadedCount === 2 && firstImgEl) {
                try { self.animateTransition(firstImgEl, self.bk, prevLayer); } catch (e) { Log.warn(self.name, e); }
              }
            };

            img.src = item.url;
            cell.appendChild(img);

            if (this.config.showExif) {
              const cellMeta = this.createExifWrapper(item, { compact: true });
              if (cellMeta) {
                cellMeta.classList.add("mmip-collage-meta-stack");
                cellMeta.dataset.mmipRole = idx === 0 ? "primary" : "companion";
                cell.appendChild(cellMeta);
              }
            }

            grid.appendChild(cell);
          });

          targetLayer.appendChild(grid);

          if (photoImage.timeCapsule) {
            const tc = photoImage.timeCapsule;
            const tcBanner = document.createElement("div");
            tcBanner.className = "mmip-timecapsule-banner";
            tcBanner.textContent = `⏳ ${tc.personName} · ${tc.yearsDiff}년의 성장 (${tc.fromYear} → ${tc.toYear})`;
            targetLayer.appendChild(tcBanner);
          }
        } else {
          // --- SINGLE IMAGE LOGIC (FS) ---
          const img = document.createElement("img");
          const isPortraitPhoto = this.isPhotoPortrait(photoImage);
          const cropProb = typeof this.config.landscapeFaceCropProbability === "number"
            ? this.config.landscapeFaceCropProbability
            : 0.45;
          const mPre = parseInt(window.getComputedStyle(document.body, null).getPropertyValue("margin-top"), 10) || 0;
          const preTw = document.body.clientWidth + mPre * 2;
          const preTh = document.body.clientHeight + mPre * 2;
          const faceCropPlan = (!isPortraitPhoto && Math.random() < cropProb)
            ? this.computeLandscapeFaceCrop(photoImage, preTw, preTh)
            : null;

          let picked;
          if (faceCropPlan) {
            const timing = this.getMotionTiming();
            const style = this.motionStyle || "cinematic";
            if (style === "still" || Math.random() < 0.35) {
              picked = {
                effectClass: "ip-still",
                duration: timing.duration,
                delay: timing.delay,
                transformOrigin: faceCropPlan.transformOrigin,
                label: `👤 인물확대 ${faceCropPlan.zoom.toFixed(1)}x · ip-still`
              };
            } else {
              const cls = Math.random() < 0.6 ? "ip-face-zoom-in" : "ip-face-zoom-out";
              picked = {
                effectClass: cls,
                duration: timing.duration,
                delay: timing.delay,
                transformOrigin: faceCropPlan.transformOrigin,
                label: `👤 인물확대 ${faceCropPlan.zoom.toFixed(1)}x · ${cls} ${timing.duration}`
              };
            }
          } else {
            picked = this.pickRegularEffect(photoImage);
          }

          img.className = `bgimage mmip-bgimage ${picked.effectClass}`;
          if (faceCropPlan) {
            img.classList.add("mmip-face-crop");
          }
          img.style.animationDuration = picked.duration;
          img.style.animationDelay = picked.delay;
          if (picked.transformOrigin) {
            img.style.transformOrigin = picked.transformOrigin;
          }
          const finalEffect = picked.label;

          img.classList.add(isPortraitPhoto ? "portrait" : "landscape");
          photoImage.effect = finalEffect;

          img.style.position = "absolute";
          img.style.opacity = self.config.opacity;

          img.onerror = (evt) => {
            Log.error("MMM-ImagesPhotos image load failed", evt.currentTarget.src);
            setTimeout(() => this.updateDom(), this.config.retryDelay);
          };

          img.onload = (evt) => {
            const eventImage = evt.currentTarget;
            const m = parseInt(window.getComputedStyle(document.body, null).getPropertyValue("margin-top"), 10) || 0;
            const w = eventImage.naturalWidth || eventImage.width;
            const h = eventImage.naturalHeight || eventImage.height;
            const tw = document.body.clientWidth + m * 2;
            const th = document.body.clientHeight + m * 2;
            const result = self.scaleImage(w, h, tw, th, true);

            if (faceCropPlan && w > h && th > tw) {
              const scaledW = Math.round(result.width * faceCropPlan.zoom);
              const scaledH = Math.round(result.height * faceCropPlan.zoom);
              const rawLeft = Math.round(tw / 2 - faceCropPlan.cxRatio * scaledW);
              const targetLeft = Math.min(0, Math.max(tw - scaledW, rawLeft));
              let targetTop;
              if (scaledH <= th) {
                targetTop = Math.round((th - scaledH) / 2);
              } else {
                const rawTop = Math.round(th * 0.40 - faceCropPlan.cyRatio * scaledH);
                targetTop = Math.min(0, Math.max(th - scaledH, rawTop));
              }
              eventImage.style.width = `${scaledW}px`;
              eventImage.style.height = `${scaledH}px`;
              eventImage.width = scaledW;
              eventImage.height = scaledH;
              eventImage.style.left = `${targetLeft}px`;
              eventImage.style.top = `${targetTop}px`;
            } else {
              eventImage.width = result.width;
              eventImage.height = result.height;
              eventImage.style.left = `${result.targetleft}px`;
              eventImage.style.top = `${result.targettop}px`;
            }

            if (self.config.fill === true) {
              self.bk.style.backgroundImage = `url(${eventImage.src})`;
            }

            try { self.animateTransition(eventImage, self.bk, prevLayer); } catch (e) { Log.warn(self.name, e); }
          };

          try { img.crossOrigin = "Anonymous"; } catch (e) {}
          img.src = photoImage.url;
          targetLayer.appendChild(img);

          if (this.config.showExif) {
            const exifWrapper = this.createExifWrapper(photoImage);
            if (exifWrapper) targetLayer.appendChild(exifWrapper);
          }
        }
      }

      this.reportCurrentPhoto();
    }
    return this.wrapper;
  },

  processPhotos(data) {
    this.photos = data;
    if (this.loaded === false) {
      if (this.suspended === false) {
        this.triggerDomUpdate();
      }
    }
    this.loaded = true;
  }
});
