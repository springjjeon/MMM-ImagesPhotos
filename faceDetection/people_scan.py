#!/usr/bin/env python3
"""
YuNet + SFace Face Recognition & Person Clustering Engine for MMM-ImagesPhotos.

Uses OpenCV 4.10 built-in FaceDetectorYN (YuNet) + FaceRecognizerSF (SFace)
with pure NumPy high-purity clustering. Preserves user-assigned names, merges,
hidden flags, and manual face reassignments across incremental scans.

Usage:
  python3 people_scan.py scan [--full]
  python3 people_scan.py single <relative_path>
  python3 people_scan.py recluster [--threshold 0.45]
"""

import argparse
import fcntl
import hashlib
import json
import os
import sys
import time
import numpy as np

cv2 = None


def ensure_cv2():
    global cv2
    if cv2 is None:
        import cv2 as _cv2
        cv2 = _cv2
    return cv2

MODULE_ROOT = "/home/pi/MagicMirror/modules/MMM-ImagesPhotos"
UPLOADS_DIR = os.path.join(MODULE_ROOT, "uploads")
CACHE_DIR = os.path.join(MODULE_ROOT, ".cache")
THUMBS_DIR = os.path.join(CACHE_DIR, "face-thumbs")
INDEX_PATH = os.path.join(CACHE_DIR, "people-index.json")
EMBEDDINGS_PATH = os.path.join(CACHE_DIR, "face-embeddings.npz")
PROGRESS_PATH = os.path.join(CACHE_DIR, "people-scan-progress.json")
LOCK_PATH = "/tmp/mmip-people-scan.lock"

MODEL_DIR = "/home/pi/.local/share/models"
YUNET_MODEL = os.path.join(MODEL_DIR, "face_detection_yunet_2023mar.onnx")
SFACE_MODEL = os.path.join(MODEL_DIR, "face_recognition_sface_2021dec.onnx")

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def atomic_write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def load_index():
    if os.path.isfile(INDEX_PATH):
        try:
            with open(INDEX_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                data.setdefault("version", 1)
                data.setdefault("people", {})
                data.setdefault("photos", {})
                data.setdefault("scanStatus", {})
                return data
        except Exception as err:
            sys.stderr.write(f"[people_scan] Warning: failed to read index: {err}\n")
    return {
        "version": 1,
        "updatedAt": int(time.time() * 1000),
        "scanStatus": {},
        "people": {},
        "photos": {},
    }


def load_embeddings():
    if not os.path.isfile(EMBEDDINGS_PATH):
        return {}
    try:
        npz = np.load(EMBEDDINGS_PATH, allow_pickle=False)
        ids = npz["ids"]
        vecs = npz["vecs"]
        return {str(ids[i]): vecs[i].astype(np.float32) for i in range(len(ids))}
    except Exception as err:
        sys.stderr.write(f"[people_scan] Warning: failed to read embeddings: {err}\n")
        return {}


def save_embeddings(emb_map):
    os.makedirs(CACHE_DIR, exist_ok=True)
    tmp = f"{EMBEDDINGS_PATH}.tmp.{os.getpid()}.npz"
    if emb_map:
        ids = np.array(list(emb_map.keys()), dtype="<U32")
        vecs = np.stack([emb_map[k] for k in ids]).astype(np.float32)
    else:
        ids = np.array([], dtype="<U32")
        vecs = np.zeros((0, 128), dtype=np.float32)
    np.savez_compressed(tmp, ids=ids, vecs=vecs)
    os.replace(tmp, EMBEDDINGS_PATH)


def write_progress(running, scanned, total, faces_found, started_at, message=""):
    try:
        atomic_write_json(PROGRESS_PATH, {
            "running": running,
            "scanned": scanned,
            "total": total,
            "facesFound": faces_found,
            "startedAt": started_at,
            "updatedAt": int(time.time() * 1000),
            "message": message,
        })
    except Exception:
        pass


def list_all_photos():
    results = []
    for root, dirs, files in os.walk(UPLOADS_DIR):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for fname in sorted(files):
            if fname.startswith("."):
                continue
            ext = os.path.splitext(fname)[1].lower()
            if ext not in IMAGE_EXTS:
                continue
            abs_path = os.path.join(root, fname)
            rel_path = os.path.relpath(abs_path, UPLOADS_DIR).replace(os.sep, "/")
            try:
                st = os.stat(abs_path)
                results.append((rel_path, abs_path, int(st.st_mtime * 1000)))
            except OSError:
                continue
    return results


def make_face_id(rel_path, idx):
    h = hashlib.sha1(f"{rel_path}#{idx}".encode("utf-8")).hexdigest()[:12]
    return f"f_{h}"


def next_person_id(people_dict):
    max_num = 0
    for pid in people_dict.keys():
        if pid.startswith("p_"):
            try:
                max_num = max(max_num, int(pid[2:]))
            except ValueError:
                pass
    return f"p_{max_num + 1:03d}"


def create_models():
    ensure_cv2()
    if not os.path.isfile(YUNET_MODEL):
        raise FileNotFoundError(f"Missing YuNet model: {YUNET_MODEL}")
    if not os.path.isfile(SFACE_MODEL):
        raise FileNotFoundError(f"Missing SFace model: {SFACE_MODEL}")
    detector = cv2.FaceDetectorYN.create(
        model=YUNET_MODEL,
        config="",
        input_size=(640, 640),
        score_threshold=0.78,
        nms_threshold=0.3,
        top_k=500,
    )
    recognizer = cv2.FaceRecognizerSF.create(SFACE_MODEL, "")
    return detector, recognizer


def save_face_thumbnail(image, box, face_id):
    """Save a nicely padded 160x160 square portrait crop for circular avatar UI."""
    ensure_cv2()
    os.makedirs(THUMBS_DIR, exist_ok=True)
    h, w = image.shape[:2]
    x, y, bw, bh = box
    cx = x + bw * 0.5
    cy = y + bh * 0.45  # slight upward bias for forehead & hair
    side = max(bw, bh) * 1.65
    x1 = int(round(cx - side * 0.5))
    y1 = int(round(cy - side * 0.5))
    x2 = int(round(cx + side * 0.5))
    y2 = int(round(cy + side * 0.5))

    # Clamp while preserving squareness as much as possible
    x1 = max(0, x1)
    y1 = max(0, y1)
    x2 = min(w, x2)
    y2 = min(h, y2)
    if x2 <= x1 or y2 <= y1:
        return False

    crop = image[y1:y2, x1:x2]
    # Center-pad to square if near image border
    ch, cw = crop.shape[:2]
    if cw != ch:
        sz = max(cw, ch)
        pad_top = (sz - ch) // 2
        pad_bottom = sz - ch - pad_top
        pad_left = (sz - cw) // 2
        pad_right = sz - cw - pad_left
        crop = cv2.copyMakeBorder(crop, pad_top, pad_bottom, pad_left, pad_right, cv2.BORDER_REPLICATE)

    thumb = cv2.resize(crop, (160, 160), interpolation=cv2.INTER_AREA)
    out_path = os.path.join(THUMBS_DIR, f"{face_id}.jpg")
    cv2.imwrite(out_path, thumb, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
    return True


def compute_face_quality(row, aligned_crop, orig_w, orig_h):
    """Score face quality (0..1) combining detection confidence, size, frontality, and sharpness."""
    ensure_cv2()
    score = float(row[14])
    bw = max(1.0, float(row[2]))
    bh = max(1.0, float(row[3]))

    # Frontality from right_eye(4,5), left_eye(6,7), nose(8,9)
    re_x, le_x, nose_x = float(row[4]), float(row[6]), float(row[8])
    eye_dist = abs(le_x - re_x)
    if eye_dist > 2.0:
        eye_mid = (re_x + le_x) * 0.5
        yaw_ratio = min(1.0, abs(nose_x - eye_mid) / (eye_dist * 0.5))
        frontality = max(0.2, 1.0 - 0.65 * yaw_ratio)
    else:
        frontality = 0.4

    # Sharpness via Laplacian variance on aligned 112x112 face
    gray = cv2.cvtColor(aligned_crop, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    sharpness = min(1.0, lap_var / 180.0)

    # Size factor
    size_ratio = min(1.0, min(bw, bh) / 140.0)
    return round(score * (0.35 + 0.30 * frontality + 0.20 * sharpness + 0.15 * size_ratio), 4)


def extract_faces_for_photo(rel_path, abs_path, detector, recognizer, max_dim=1280):
    ensure_cv2()
    img = cv2.imread(abs_path)
    if img is None:
        return [], {}

    orig_h, orig_w = img.shape[:2]
    scale = 1.0
    proc = img
    if max(orig_h, orig_w) > max_dim:
        scale = max_dim / float(max(orig_h, orig_w))
        proc = cv2.resize(img, (max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))), interpolation=cv2.INTER_AREA)

    ph, pw = proc.shape[:2]
    detector.setInputSize((pw, ph))
    _, raw_faces = detector.detect(proc)

    if raw_faces is None or len(raw_faces) == 0:
        return [], {}

    inv = 1.0 / scale
    min_face_px = 36 if max(orig_w, orig_h) < 1200 else 48
    faces_meta = []
    face_embs = {}

    # Sort deterministically left-to-right so face IDs stay stable
    rows = sorted(raw_faces, key=lambda r: (float(r[0]), float(r[1])))
    kept_idx = 0
    for row in rows:
        x = max(0, int(round(float(row[0]) * inv)))
        y = max(0, int(round(float(row[1]) * inv)))
        bw = min(orig_w - x, int(round(float(row[2]) * inv)))
        bh = min(orig_h - y, int(round(float(row[3]) * inv)))
        if bw < min_face_px or bh < min_face_px:
            continue

        try:
            aligned = recognizer.alignCrop(proc, row)
            feat = recognizer.feature(aligned).reshape(-1).astype(np.float32)
            norm = float(np.linalg.norm(feat))
            if norm < 1e-6:
                continue
            feat = feat / norm
        except Exception:
            continue

        face_id = make_face_id(rel_path, kept_idx)
        kept_idx += 1
        quality = compute_face_quality(row, aligned, orig_w, orig_h)
        save_face_thumbnail(img, (x, y, bw, bh), face_id)

        faces_meta.append({
            "faceId": face_id,
            "personId": None,
            "box": [x, y, bw, bh],
            "score": round(float(row[14]), 4),
            "quality": quality,
            "manual": False,
        })
        face_embs[face_id] = feat

    return faces_meta, face_embs


def select_diverse_exemplars(entries, max_exemplars=24):
    """
    Pick up to max_exemplars diverse, high-quality face vectors using
    farthest-point sampling so merged age/angle/lighting sub-clusters
    (e.g. baby photos, side profiles, glasses) are all well represented.
    entries: list of (quality, is_manual, vec)
    """
    if not entries:
        return np.zeros((0, 128), dtype=np.float32)

    # Prefer higher quality and user-confirmed (merged/manual) faces in candidate pool
    ranked = sorted(entries, key=lambda t: t[0] + (0.08 if t[1] else 0.0), reverse=True)
    manual_pool = [t for t in ranked if t[1] and t[0] >= 0.28][:80]
    auto_pool = [t for t in ranked if not t[1] and t[0] >= 0.42][:120]
    pool = manual_pool + auto_pool
    if not pool:
        pool = ranked[:max_exemplars]

    # Deduplicate by object identity preserving order
    seen_ids = set()
    uniq_pool = []
    for item in pool:
        key = id(item[2])
        if key not in seen_ids:
            seen_ids.add(key)
            uniq_pool.append(item)
    pool = uniq_pool

    if len(pool) <= max_exemplars:
        return np.stack([t[2] for t in pool]).astype(np.float32)

    # Seed with highest quality face
    selected = [pool[0][2]]
    used = {0}
    pool_vecs = np.stack([t[2] for t in pool]).astype(np.float32)
    pool_quals = np.array([t[0] + (0.08 if t[1] else 0.0) for t in pool], dtype=np.float32)
    # Track max similarity of each candidate to currently selected exemplars
    max_sims = pool_vecs @ selected[0]

    while len(selected) < max_exemplars and len(used) < len(pool):
        best_idx = -1
        best_gain = -1.0
        for idx in range(len(pool)):
            if idx in used:
                continue
            msim = float(max_sims[idx])
            if msim >= 0.88:
                continue  # skip near-duplicate burst shot
            gain = (1.0 - msim) * 0.72 + float(pool_quals[idx]) * 0.28
            if gain > best_gain:
                best_gain = gain
                best_idx = idx
        if best_idx < 0:
            break
        used.add(best_idx)
        chosen = pool_vecs[best_idx]
        selected.append(chosen)
        max_sims = np.maximum(max_sims, pool_vecs @ chosen)

    return np.stack(selected).astype(np.float32)


def build_person_centroids(index_data, emb_map):
    """Compute normalized centroid + diverse exemplar matrix for each existing person."""
    person_entries = {}
    for photo in index_data["photos"].values():
        for face in photo.get("faces", []):
            pid = face.get("personId")
            fid = face.get("faceId")
            if pid and pid in index_data["people"] and fid in emb_map:
                person_entries.setdefault(pid, []).append((
                    float(face.get("quality", 0.5)),
                    bool(face.get("manual", False)),
                    emb_map[fid],
                ))

    centroids = {}
    exemplars = {}
    for pid, entries in person_entries.items():
        entries.sort(key=lambda t: t[0], reverse=True)
        top = [v for _, _, v in entries[:40]]
        mat = np.stack(top).astype(np.float32)
        c = mat.mean(axis=0)
        norm = float(np.linalg.norm(c))
        if norm > 1e-6:
            centroids[pid] = c / norm
            exemplars[pid] = select_diverse_exemplars(entries, max_exemplars=24)
    return centroids, exemplars


def match_existing_person(vec, centroids, exemplars, centroid_thresh=0.42, top3_thresh=0.43, exemplar_thresh=0.48):
    candidates = []
    for pid, c in centroids.items():
        csim = float(np.dot(vec, c))
        ex = exemplars.get(pid)
        if ex is not None and len(ex) > 0:
            sims = ex @ vec
            top1 = float(np.max(sims))
            k = min(3, len(sims))
            top3 = float(np.mean(np.partition(sims, -k)[-k:]))
        else:
            top1 = csim
            top3 = csim

        matched = (
            csim >= centroid_thresh
            or (top3 >= top3_thresh and csim >= 0.30)
            or (top1 >= exemplar_thresh and csim >= 0.28)
        )
        if matched:
            combined = 0.45 * csim + 0.35 * top3 + 0.20 * top1
            candidates.append((combined, pid))

    if not candidates:
        return None
    candidates.sort(key=lambda t: t[0], reverse=True)
    best_score, best_pid = candidates[0]
    # Margin guard: avoid ambiguous sibling/lookalike swaps on borderline scores
    if len(candidates) >= 2:
        second_score = candidates[1][0]
        if best_score < 0.48 and (best_score - second_score) < 0.03:
            return None
    return best_pid


def reverify_auto_classified_faces(index_data, emb_map):
    """
    Re-check AI auto-classified faces (manual=False, verified=False) inside named people
    against the latest centroids & diverse exemplars of all named people:
      1) If another named person matches strongly (>= 0.48) and beats current person by >= 0.08,
         automatically move the face to that better-matching named person.
      2) If the face has very low similarity to its current person (self_score < 0.34 and top1 < 0.38),
         release it back to unassigned so it can be re-clustered cleanly.
    Never modifies any face with manual=True or verified=True.
    """
    centroids, exemplars = build_person_centroids(index_data, emb_map)
    named_pids = [
        pid for pid, pinfo in index_data["people"].items()
        if not pinfo.get("hidden") and pinfo.get("name") and str(pinfo.get("name")).strip()
        and pid in centroids
    ]
    if not named_pids:
        return {"moved": 0, "ejected": 0}

    named_set = set(named_pids)
    moved = 0
    ejected = 0

    for photo in index_data["photos"].values():
        for face in photo.get("faces", []):
            if face.get("manual") or face.get("verified"):
                continue
            pid = face.get("personId")
            if pid not in named_set:
                continue
            fid = face.get("faceId")
            vec = emb_map.get(fid)
            if vec is None:
                continue

            # Self score (excluding exact self-match from exemplars)
            csim = float(np.dot(vec, centroids[pid]))
            sex = exemplars.get(pid)
            if sex is not None and len(sex) > 0:
                sims = sex @ vec
                non_self = sims[sims < 0.995]
                if len(non_self) > 0:
                    k = min(3, len(non_self))
                    top3 = float(np.mean(np.partition(non_self, -k)[-k:]))
                    top1 = float(np.max(non_self))
                else:
                    top3, top1 = csim, csim
            else:
                top3, top1 = csim, csim
            self_score = 0.55 * csim + 0.45 * top3

            # Best other named person
            best_other_pid = None
            best_other_score = -1.0
            for opid in named_pids:
                if opid == pid:
                    continue
                oc = float(np.dot(vec, centroids[opid]))
                oex = exemplars.get(opid)
                if oex is not None and len(oex) > 0:
                    osims = oex @ vec
                    ok = min(3, len(osims))
                    otop3 = float(np.mean(np.partition(osims, -ok)[-ok:]))
                else:
                    otop3 = oc
                oscore = 0.55 * oc + 0.45 * otop3
                if oscore > best_other_score:
                    best_other_score = oscore
                    best_other_pid = opid

            if best_other_pid is not None and best_other_score >= 0.48 and best_other_score >= self_score + 0.08:
                face["personId"] = best_other_pid
                moved += 1
            elif self_score < 0.34 and top1 < 0.38:
                face["personId"] = None
                ejected += 1

    return {"moved": moved, "ejected": ejected}


def reset_unnamed_faces_for_reclassification(index_data):
    """
    Preserve all named people, hidden people, and manually assigned/excluded faces;
    release unnamed non-manual faces so they can be re-evaluated against updated named people.
    """
    keep_people = {
        pid: pinfo for pid, pinfo in index_data["people"].items()
        if (pinfo.get("name") and str(pinfo.get("name")).strip()) or pinfo.get("hidden")
    }
    released = 0
    for photo in index_data["photos"].values():
        for face in photo.get("faces", []):
            if face.get("manual"):
                pid = face.get("personId")
                if pid and pid in index_data["people"]:
                    keep_people[pid] = index_data["people"][pid]
                continue
            if face.get("personId") not in keep_people:
                if face.get("personId") is not None:
                    released += 1
                face["personId"] = None

    index_data["people"] = keep_people
    return released


def cluster_unassigned_faces(index_data, emb_map, threshold=0.45):
    """
    Pure-NumPy quality-ordered centroid clustering + average-linkage refinement.
    1) Matches unassigned faces against existing named/retained people first.
    2) Clusters remaining unassigned faces into high-purity new people clusters.
    """
    centroids, exemplars = build_person_centroids(index_data, emb_map)

    unassigned = []
    for rel_path, photo in index_data["photos"].items():
        for face in photo.get("faces", []):
            if face.get("manual"):
                continue
            pid = face.get("personId")
            if pid and pid in index_data["people"]:
                continue
            fid = face.get("faceId")
            if fid in emb_map:
                unassigned.append((face.get("quality", 0.5), rel_path, face, emb_map[fid]))

    # Sort highest quality faces first to seed pure centroids
    unassigned.sort(key=lambda t: t[0], reverse=True)

    # Phase 1: Match against existing people
    still_unassigned = []
    for qual, rel_path, face, vec in unassigned:
        matched_pid = match_existing_person(vec, centroids, exemplars)
        if matched_pid:
            face["personId"] = matched_pid
        else:
            still_unassigned.append((qual, rel_path, face, vec))

    if not still_unassigned:
        return

    # Phase 2: Seed new clusters in quality order
    # Each cluster: {"vecs": [v...], "centroid": v, "items": [(qual, rel_path, face, vec)...]}
    clusters = []
    seed_thresh = threshold
    for item in still_unassigned:
        qual, rel_path, face, vec = item
        best_idx = -1
        best_sim = -1.0
        for idx, cl in enumerate(clusters):
            sim = float(np.dot(vec, cl["centroid"]))
            if sim > best_sim:
                best_sim = sim
                best_idx = idx

        if best_idx >= 0 and best_sim >= seed_thresh:
            # Verify against top-5 anchor members to prevent chain drift
            anchors = clusters[best_idx]["vecs"][:8]
            max_anchor_sim = max(float(np.dot(vec, a)) for a in anchors)
            if max_anchor_sim >= (seed_thresh - 0.02):
                cl = clusters[best_idx]
                cl["items"].append(item)
                cl["vecs"].append(vec)
                c = np.mean(cl["vecs"][:30], axis=0)
                n = float(np.linalg.norm(c))
                if n > 1e-6:
                    cl["centroid"] = c / n
                continue

        clusters.append({
            "vecs": [vec],
            "centroid": vec.copy(),
            "items": [item],
        })

    # Phase 3: Merge split clusters with strict average-linkage verification
    merge_thresh = threshold + 0.02
    merged = True
    while merged and len(clusters) > 1:
        merged = False
        c_mat = np.stack([cl["centroid"] for cl in clusters]).astype(np.float32)
        sim_mat = c_mat @ c_mat.T
        np.fill_diagonal(sim_mat, -1.0)
        best_flat = int(np.argmax(sim_mat))
        i, j = divmod(best_flat, len(clusters))
        if sim_mat[i, j] < merge_thresh:
            break

        # Verify cross-similarity between top members of cluster i and j
        va = np.stack(clusters[i]["vecs"][:15])
        vb = np.stack(clusters[j]["vecs"][:15])
        cross = va @ vb.T
        top_half = np.sort(cross.reshape(-1))[-(max(1, cross.size // 2)):]
        if float(np.mean(top_half)) >= (threshold - 0.01):
            # Merge smaller into larger
            if len(clusters[i]["items"]) < len(clusters[j]["items"]):
                i, j = j, i
            clusters[i]["items"].extend(clusters[j]["items"])
            clusters[i]["vecs"].extend(clusters[j]["vecs"])
            c = np.mean(clusters[i]["vecs"][:30], axis=0)
            n = float(np.linalg.norm(c))
            if n > 1e-6:
                clusters[i]["centroid"] = c / n
            clusters.pop(j)
            merged = True
        else:
            # Cannot merge this pair; stop to keep purity high
            break

    # Phase 4: Attach singleton faces to multi-face clusters if reasonably close
    multi_clusters = [cl for cl in clusters if len(cl["items"]) >= 2]
    singletons = [cl for cl in clusters if len(cl["items"]) == 1]
    remaining_singletons = []
    attach_thresh = max(0.39, threshold - 0.04)
    for scl in singletons:
        vec = scl["vecs"][0]
        best_cl = None
        best_sim = -1.0
        for mcl in multi_clusters:
            sim = float(np.dot(vec, mcl["centroid"]))
            if sim > best_sim:
                best_sim = sim
                best_cl = mcl
        if best_cl is not None and best_sim >= attach_thresh:
            best_cl["items"].extend(scl["items"])
            best_cl["vecs"].extend(scl["vecs"])
        else:
            remaining_singletons.append(scl)

    final_clusters = multi_clusters + remaining_singletons
    # Sort largest clusters first so p_001, p_002... correspond to main family members
    final_clusters.sort(key=lambda cl: len(cl["items"]), reverse=True)

    now_ms = int(time.time() * 1000)
    for cl in final_clusters:
        pid = next_person_id(index_data["people"])
        best_face = max(cl["items"], key=lambda t: t[0])[2]
        index_data["people"][pid] = {
            "id": pid,
            "name": "",
            "hidden": False,
            "coverFaceId": best_face["faceId"],
            "coverPinned": False,
            "photoCount": 0,
            "createdAt": now_ms,
        }
        for _, _, face, _ in cl["items"]:
            face["personId"] = pid


def rebuild_person_stats_and_cleanup(index_data, emb_map):
    """Recompute photoCount, best coverFaceId, prune empty unnamed people and orphan thumbs."""
    photo_sets = {}
    best_face_by_person = {}
    valid_face_ids = set()

    for rel_path, photo in index_data["photos"].items():
        for face in photo.get("faces", []):
            fid = face.get("faceId")
            pid = face.get("personId")
            if fid:
                valid_face_ids.add(fid)
            if pid and pid in index_data["people"]:
                photo_sets.setdefault(pid, set()).add(rel_path)
                q = face.get("quality", 0.0)
                prev = best_face_by_person.get(pid)
                if prev is None or q > prev[0]:
                    best_face_by_person[pid] = (q, fid)

    # Update counts and prune empty people (unless user explicitly named them)
    to_delete = []
    for pid, pinfo in index_data["people"].items():
        cnt = len(photo_sets.get(pid, set()))
        pinfo["photoCount"] = cnt
        if cnt == 0 and not pinfo.get("name"):
            to_delete.append(pid)
            continue
        best = best_face_by_person.get(pid)
        if best and (not pinfo.get("coverPinned") or pinfo.get("coverFaceId") not in valid_face_ids):
            pinfo["coverFaceId"] = best[1]

    for pid in to_delete:
        del index_data["people"][pid]

    # Prune orphan embeddings
    for fid in list(emb_map.keys()):
        if fid not in valid_face_ids:
            del emb_map[fid]

    # Prune orphan thumbnails
    if os.path.isdir(THUMBS_DIR):
        for fname in os.listdir(THUMBS_DIR):
            if fname.endswith(".jpg"):
                fid = fname[:-4]
                if fid not in valid_face_ids:
                    try:
                        os.remove(os.path.join(THUMBS_DIR, fname))
                    except OSError:
                        pass


def cmd_scan(full=False, threshold=0.45):
    started_at = int(time.time() * 1000)
    index_data = load_index()
    emb_map = load_embeddings()

    all_photos = list_all_photos()
    current_rel_set = {rel for rel, _, _ in all_photos}

    # Remove deleted photos
    for rel in list(index_data["photos"].keys()):
        if rel not in current_rel_set:
            del index_data["photos"][rel]

    to_scan = []
    for rel_path, abs_path, mtime_ms in all_photos:
        prev = index_data["photos"].get(rel_path)
        if full or prev is None or prev.get("mtimeMs") != mtime_ms:
            to_scan.append((rel_path, abs_path, mtime_ms))

    total = len(to_scan)
    faces_found = 0
    if total > 0:
        write_progress(True, 0, total, 0, started_at, "모델 로딩 중...")
        detector, recognizer = create_models()

        for idx, (rel_path, abs_path, mtime_ms) in enumerate(to_scan, 1):
            # Preserve manual assignments if re-scanning same file
            prev_faces = {}
            if rel_path in index_data["photos"]:
                for pf in index_data["photos"][rel_path].get("faces", []):
                    if pf.get("manual"):
                        prev_faces[pf["faceId"]] = pf["personId"]

            faces_meta, face_embs = extract_faces_for_photo(rel_path, abs_path, detector, recognizer)
            for fm in faces_meta:
                if fm["faceId"] in prev_faces:
                    fm["personId"] = prev_faces[fm["faceId"]]
                    fm["manual"] = True
            emb_map.update(face_embs)
            faces_found += len(faces_meta)

            index_data["photos"][rel_path] = {
                "mtimeMs": mtime_ms,
                "faces": faces_meta,
            }

            if idx % 10 == 0 or idx == total:
                write_progress(True, idx, total, faces_found, started_at, f"사진 분석 중 ({idx}/{total})")

    write_progress(True, total, total, faces_found, started_at, "자동 분류 얼굴 재점검 및 미지정 인물 재분류 중...")
    reverify_stats = reverify_auto_classified_faces(index_data, emb_map)
    reclassified_pool = reset_unnamed_faces_for_reclassification(index_data)
    cluster_unassigned_faces(index_data, emb_map, threshold=threshold)
    rebuild_person_stats_and_cleanup(index_data, emb_map)

    now_ms = int(time.time() * 1000)
    total_faces = sum(len(p.get("faces", [])) for p in index_data["photos"].values())
    index_data["updatedAt"] = now_ms
    index_data["scanStatus"] = {
        "running": False,
        "scannedFiles": len(index_data["photos"]),
        "totalFiles": len(all_photos),
        "totalFaces": total_faces,
        "peopleCount": len(index_data["people"]),
        "lastScanAt": now_ms,
    }

    save_embeddings(emb_map)
    atomic_write_json(INDEX_PATH, index_data)
    write_progress(False, total, total, faces_found, started_at, "완료")

    summary = {
        "ok": True,
        "scannedNew": total,
        "autoReverifiedMoved": reverify_stats["moved"],
        "autoReverifiedEjected": reverify_stats["ejected"],
        "reclassifiedUnnamedFaces": reclassified_pool,
        "totalPhotos": len(index_data["photos"]),
        "totalFaces": total_faces,
        "peopleCount": len(index_data["people"]),
        "multiPhotoPeople": sum(1 for p in index_data["people"].values() if p.get("photoCount", 0) >= 2),
        "elapsedSec": round((now_ms - started_at) / 1000.0, 1),
    }
    print(json.dumps(summary, ensure_ascii=False))


def cmd_single(rel_path, threshold=0.45):
    rel_path = rel_path.replace("\\", "/").lstrip("/")
    abs_path = os.path.join(UPLOADS_DIR, rel_path)
    if not os.path.isfile(abs_path):
        print(json.dumps({"ok": False, "error": "File not found"}))
        return

    ext = os.path.splitext(abs_path)[1].lower()
    if ext not in IMAGE_EXTS:
        print(json.dumps({"ok": True, "skipped": True}))
        return

    index_data = load_index()
    emb_map = load_embeddings()
    detector, recognizer = create_models()

    mtime_ms = int(os.stat(abs_path).st_mtime * 1000)
    faces_meta, face_embs = extract_faces_for_photo(rel_path, abs_path, detector, recognizer)
    emb_map.update(face_embs)
    index_data["photos"][rel_path] = {
        "mtimeMs": mtime_ms,
        "faces": faces_meta,
    }

    if faces_meta:
        cluster_unassigned_faces(index_data, emb_map, threshold=threshold)
    rebuild_person_stats_and_cleanup(index_data, emb_map)

    now_ms = int(time.time() * 1000)
    index_data["updatedAt"] = now_ms
    index_data["scanStatus"]["scannedFiles"] = len(index_data["photos"])
    index_data["scanStatus"]["totalFaces"] = sum(len(p.get("faces", [])) for p in index_data["photos"].values())
    index_data["scanStatus"]["peopleCount"] = len(index_data["people"])

    save_embeddings(emb_map)
    atomic_write_json(INDEX_PATH, index_data)
    print(json.dumps({
        "ok": True,
        "path": rel_path,
        "faces": len(faces_meta),
        "personIds": [f["personId"] for f in faces_meta if f.get("personId")],
    }, ensure_ascii=False))


def cmd_recluster(threshold=0.45):
    started_at = int(time.time() * 1000)
    index_data = load_index()
    emb_map = load_embeddings()

    # Re-verify auto-classified faces inside named people, then reclassify all unnamed faces
    reverify_stats = reverify_auto_classified_faces(index_data, emb_map)
    released = reset_unnamed_faces_for_reclassification(index_data)
    cluster_unassigned_faces(index_data, emb_map, threshold=threshold)
    rebuild_person_stats_and_cleanup(index_data, emb_map)

    now_ms = int(time.time() * 1000)
    index_data["updatedAt"] = now_ms
    index_data["scanStatus"]["peopleCount"] = len(index_data["people"])
    atomic_write_json(INDEX_PATH, index_data)

    print(json.dumps({
        "ok": True,
        "autoReverifiedMoved": reverify_stats["moved"],
        "autoReverifiedEjected": reverify_stats["ejected"],
        "releasedUnnamedFaces": released,
        "peopleCount": len(index_data["people"]),
        "multiPhotoPeople": sum(1 for p in index_data["people"].values() if p.get("photoCount", 0) >= 2),
        "elapsedSec": round((now_ms - started_at) / 1000.0, 2),
    }, ensure_ascii=False))


def cmd_audit(person_id, max_sim=0.44, limit=60):
    """
    Re-verify faces currently assigned to person_id and surface potential
    misclassifications (low self-similarity outliers or faces closer to another named person).
    Skips faces explicitly marked verified=True by the user.
    """
    index_data = load_index()
    emb_map = load_embeddings()

    if person_id not in index_data["people"]:
        print(json.dumps({"ok": False, "error": "인물을 찾을 수 없습니다."}, ensure_ascii=False))
        return

    centroids, exemplars = build_person_centroids(index_data, emb_map)
    self_centroid = centroids.get(person_id)
    self_ex = exemplars.get(person_id)
    if self_centroid is None:
        print(json.dumps({"ok": True, "personId": person_id, "totalChecked": 0, "suspects": []}, ensure_ascii=False))
        return

    # Build comparison set of other named (non-hidden) people
    other_named = {
        pid: pinfo for pid, pinfo in index_data["people"].items()
        if pid != person_id and not pinfo.get("hidden") and pinfo.get("name") and str(pinfo.get("name")).strip()
        and pid in centroids
    }

    suspects = []
    total_checked = 0

    for rel_path, photo in index_data["photos"].items():
        for face in photo.get("faces", []):
            if face.get("personId") != person_id:
                continue
            if face.get("verified"):
                continue
            fid = face.get("faceId")
            vec = emb_map.get(fid)
            if vec is None:
                continue

            total_checked += 1
            csim = float(np.dot(vec, self_centroid))
            if self_ex is not None and len(self_ex) > 0:
                sims = self_ex @ vec
                # Exclude exact self-match (~0.999) when computing exemplar support
                non_self = sims[sims < 0.995]
                if len(non_self) > 0:
                    k = min(3, len(non_self))
                    top3 = float(np.mean(np.partition(non_self, -k)[-k:]))
                    top1 = float(np.max(non_self))
                else:
                    top3 = csim
                    top1 = csim
            else:
                top3 = csim
                top1 = csim

            self_score = 0.55 * csim + 0.45 * top3

            # Check similarity to all other named people
            best_other_pid = None
            best_other_name = ""
            best_other_score = -1.0
            for opid, opinfo in other_named.items():
                oc = float(np.dot(vec, centroids[opid]))
                oex = exemplars.get(opid)
                if oex is not None and len(oex) > 0:
                    osims = oex @ vec
                    ok = min(3, len(osims))
                    otop3 = float(np.mean(np.partition(osims, -ok)[-ok:]))
                else:
                    otop3 = oc
                oscore = 0.55 * oc + 0.45 * otop3
                if oscore > best_other_score:
                    best_other_score = oscore
                    best_other_pid = opid
                    best_other_name = str(opinfo.get("name", "")).strip()

            better_other = (
                best_other_pid is not None
                and best_other_score >= 0.42
                and best_other_score > self_score + 0.025
            )
            low_self = self_score < max_sim

            if better_other or low_self:
                reason = "other_match" if better_other else "low_similarity"
                severity = (best_other_score - self_score + 0.35) if better_other else (max_sim - self_score)
                suspects.append({
                    "relPath": rel_path,
                    "faceId": fid,
                    "box": face.get("box"),
                    "quality": face.get("quality", 0.5),
                    "selfScore": round(self_score, 3),
                    "centroidSim": round(csim, 3),
                    "top1Sim": round(top1, 3),
                    "reason": reason,
                    "severity": round(severity, 4),
                    "suggestedPersonId": best_other_pid if better_other else None,
                    "suggestedName": best_other_name if better_other else "",
                    "suggestedScore": round(best_other_score, 3) if better_other else None,
                })

    suspects.sort(key=lambda s: s["severity"], reverse=True)
    print(json.dumps({
        "ok": True,
        "personId": person_id,
        "totalChecked": total_checked,
        "totalSuspects": len(suspects),
        "suspects": suspects[:limit],
    }, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan")
    p_scan.add_argument("--full", action="store_true")
    p_scan.add_argument("--threshold", type=float, default=0.45)

    p_single = sub.add_parser("single")
    p_single.add_argument("rel_path")
    p_single.add_argument("--threshold", type=float, default=0.45)

    p_re = sub.add_parser("recluster")
    p_re.add_argument("--threshold", type=float, default=0.45)

    p_au = sub.add_parser("audit")
    p_au.add_argument("person_id")
    p_au.add_argument("--max-sim", type=float, default=0.44)
    p_au.add_argument("--limit", type=int, default=60)

    args = parser.parse_args()

    # Lower CPU priority so MagicMirror slideshow stays silky smooth
    try:
        os.nice(12)
    except OSError:
        pass

    # Read-only audit does not need exclusive write lock
    if args.cmd == "audit":
        cmd_audit(args.person_id, max_sim=args.max_sim, limit=args.limit)
        return

    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(LOCK_PATH, "w") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        if args.cmd == "scan":
            cmd_scan(full=args.full, threshold=args.threshold)
        elif args.cmd == "single":
            cmd_single(args.rel_path, threshold=args.threshold)
        elif args.cmd == "recluster":
            cmd_recluster(threshold=args.threshold)


if __name__ == "__main__":
    main()
