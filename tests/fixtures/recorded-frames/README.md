# tests/fixtures/recorded-frames

预录帧 fixture 目录。

## 当前内容（T22）

- `sample.bin` — 合成 fixture（10.36 KB / 70 帧，session=0x1234，blockLen=128，payload=4KB）。
  - 生成命令：
    ```bash
    node scripts/recorded-frames-to-bin.mjs \
      --synthetic \
      --output tests/fixtures/recorded-frames/sample.bin \
      --session-id 0x1234 \
      --payload-bytes 4096 \
      --block-len 128 \
      --drop-rate 0.20 \
      --dup-rate 0.05 \
      --seed 0xC0FFEE
    ```
  - 字节布局：每帧恰好 `HEADER_LEN(20) + blockLen(128) = 148` 字节，共 70 帧。
  - 由 `src/receiver/recorded-frame-fixture.ts → loadFixture()` 直接消费。
- `sample.webm` — 30s 30fps 录制视频的**占位文件**（说明性）。
  - 真实 .webm 由 `tests/scripts/extract-frames.sh` 用 ffmpeg 解码后 + Node 打包生成；
    ffmpeg 不在仓库运行时无法生成。本仓库 CI 使用 sample.bin 替代。
  - 生成 .webm 的命令（需本地安装 ffmpeg）：
    ```bash
    ffmpeg -f lavfi -i testsrc=duration=30:size=640x480:rate=30 \
      tests/fixtures/recorded-frames/sample.webm
    bash tests/scripts/extract-frames.sh \
      tests/fixtures/recorded-frames/sample.webm 100 \
      tests/fixtures/recorded-frames/from-webm.bin
    ```

## 字节布局（fixture 契约）

```
offset 0   : 0xd1 0x0c               (magic)
offset 2   : u16 sessionId           (LE)
offset 4   : u32 seq                 (LE)
offset 8   : u16 k                   (LE)
offset 10  : u16 blockLen            (LE)
offset 12  : u32 totalLen            (LE)
offset 16  : u32 payloadFnv          (LE)
offset 20  : [blockLen bytes payload]
```

## 禁止

- 任何时候不得包含真实住院号、处方号、患者姓名、真实身份证号。
- 不得包含未脱敏的患者数据。
- 不得依赖 HIS / EMR / LIS / 医保平台回传数据。

## 在测试中的使用

```ts
import { loadFixture, ingestFixture } from '../../src/receiver/recorded-frame-fixture.js';
import { CameraLoop } from '../../src/receiver/camera-loop.js';

const stream = await loadFixture('tests/fixtures/recorded-frames/sample.bin');
const loop = new CameraLoop();
const { result } = await ingestFixture(loop, stream);
expect(result?.hashMatched).toBe(true);
```