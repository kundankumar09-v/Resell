"""
Download 250 Unrelated Product Distractor Photos for ReSell Benchmark.
Sourced from the public dataset: ceyda/fashion-products-small (Kaggle Fashion Product Images Dataset, Apache-2.0 / CC0).
Appends entries to eval/SOURCES.md and saves images to eval/distractors/.
"""

import os
import json
import urllib.request
import concurrent.futures
import time

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
DISTRACTORS_DIR = os.path.join(EVAL_DIR, "distractors")
SOURCES_MD = os.path.join(EVAL_DIR, "SOURCES.md")
DISTRACTOR_META_PATH = os.path.join(DISTRACTORS_DIR, "distractors_meta.json")

os.makedirs(DISTRACTORS_DIR, exist_ok=True)

TARGET_COUNT = 250


def fetch_dataset_rows(target_count=250):
    rows = []
    offset = 0
    while len(rows) < target_count:
        limit = min(100, target_count - len(rows))
        url = f"https://datasets-server.huggingface.co/rows?dataset=ceyda/fashion-products-small&config=default&split=train&offset={offset}&limit={limit}"
        req = urllib.request.Request(url, headers={"User-Agent": "ReSell-Benchmark/1.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read())
            batch = data.get("rows", [])
            if not batch:
                break
            rows.extend(batch)
            offset += len(batch)
    return rows[:target_count]


def download_single(item):
    idx, row_data = item
    row = row_data["row"]
    filename = f"distractor_{idx+1:03d}_{row['id']}.jpg"
    dest_path = os.path.join(DISTRACTORS_DIR, filename)

    meta = {
        "id": f"distractor_{idx+1:03d}",
        "dataset_id": row["id"],
        "filename": filename,
        "masterCategory": row.get("masterCategory", "Product"),
        "subCategory": row.get("subCategory", "General"),
        "gender": row.get("gender", "Unisex"),
        "product_link": row.get("link", ""),
        "image_src": row["image"]["src"],
        "license": "Public Domain / CC0 (Kaggle Fashion Products Dataset)",
    }

    if os.path.exists(dest_path) and os.path.getsize(dest_path) > 1000:
        return meta, True

    for attempt in range(3):
        try:
            req = urllib.request.Request(row["image"]["src"], headers={"User-Agent": "ReSell-Benchmark/1.0"})
            with urllib.request.urlopen(req, timeout=15) as r, open(dest_path, "wb") as f:
                f.write(r.read())
            return meta, True
        except Exception as e:
            if attempt == 2:
                print(f"Failed {filename}: {e}")
                return meta, False
            time.sleep(0.5)
    return meta, False


def main():
    print(f"Fetching metadata for {TARGET_COUNT} distractor product photos from ceyda/fashion-products-small...")
    rows = fetch_dataset_rows(TARGET_COUNT)
    print(f"Fetched {len(rows)} item records. Starting concurrent download (10 workers)...")

    items = list(enumerate(rows))
    metas = []
    success_count = 0

    t0 = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as executor:
        for meta, success in executor.map(download_single, items):
            metas.append(meta)
            if success:
                success_count += 1
            if len(metas) % 50 == 0:
                print(f"  Downloaded {len(metas)}/{len(items)} distractors...")

    print(f"Successfully downloaded {success_count}/{len(items)} distractors in {time.time()-t0:.2f}s.")

    # Save distractor metadata JSON
    with open(DISTRACTOR_META_PATH, "w", encoding="utf-8") as f:
        json.dump(metas, f, indent=2)

    # Append to SOURCES.md
    print("Updating eval/SOURCES.md with distractor source attributions...")
    with open(SOURCES_MD, "a", encoding="utf-8") as f:
        f.write("\n## 4. Indexed Set Distractors (250 Unrelated Product Photos)\n\n")
        f.write("Sourced from the public [Kaggle Fashion Product Images Dataset](https://www.kaggle.com/datasets/paramaggarwal/fashion-product-images-dataset) via `ceyda/fashion-products-small` on Hugging Face (Public Domain / CC0).\n\n")
        f.write("| Index ID | File | Category | Subcategory | Dataset Link | License |\n")
        f.write("| --- | --- | --- | --- | --- | --- |\n")
        for m in metas:
            link = m["product_link"] if m["product_link"] else "https://huggingface.co/datasets/ceyda/fashion-products-small"
            f.write(f"| `{m['id']}` | `{m['filename']}` | {m['masterCategory']} | {m['subCategory']} | [Product Link]({link}) | {m['license']} |\n")

    print(f"Updated {SOURCES_MD} successfully.")


if __name__ == "__main__":
    main()
