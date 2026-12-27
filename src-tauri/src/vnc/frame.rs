//! Gemeinsames Bildformat für RDP und VNC, direkt aus dem Bildspeicher
//! in die Tauri-Nachricht. Keine zweite RGBA-Kopie für die Rechtecke.
use super::decode::Rect;

/// Art 7, Anzahl, dann je x/y/b/h (Big Endian) und RGBA. Die Rechtecke
/// kommen bereits geprüft und zusammengefasst aus dem jeweiligen Decoder.
pub(crate) fn pack(rects: &[Rect], data: &[u8], stride: usize, opaque: bool) -> Vec<u8> {
    let len = rects.iter().map(|r| 8 + usize::from(r.w) * usize::from(r.h) * 4).sum::<usize>();
    let mut out = Vec::with_capacity(3 + len);
    out.push(7);
    out.extend_from_slice(&(rects.len() as u16).to_be_bytes());
    for r in rects {
        for n in [r.x, r.y, r.w, r.h] {
            out.extend_from_slice(&n.to_be_bytes());
        }
        let width = usize::from(r.w) * 4;
        let start = usize::from(r.y) * stride + usize::from(r.x) * 4;
        if !opaque && width == stride {
            out.extend_from_slice(&data[start..start + width * usize::from(r.h)]);
            continue;
        }
        for row in 0..usize::from(r.h) {
            let i = start + row * stride;
            let at = out.len();
            out.extend_from_slice(&data[i..i + width]);
            if opaque {
                // RDP liefert RGBX. Den Alphakanal direkt in der gerade kopierten Zeile setzen.
                out[at..].as_chunks_mut::<4>().0.iter_mut().for_each(|px| px[3] = 255);
            }
        }
    }
    out
}

/// Nur für den RDP-Test, der ein Bild aus den tatsächlich versandten Daten rekonstruiert.
#[cfg(test)]
pub(crate) fn unpack(frame: &[u8]) -> impl Iterator<Item = (Rect, &[u8])> {
    assert_eq!(frame[0], 7);
    let count = u16::from_be_bytes([frame[1], frame[2]]);
    let mut rest = &frame[3..];
    (0..count).map(move |_| {
        let word = |at: usize| u16::from_be_bytes([rest[at], rest[at + 1]]);
        let r = Rect { x: word(0), y: word(2), w: word(4), h: word(6) };
        let (pixels, tail) = rest[8..].split_at(usize::from(r.w) * usize::from(r.h) * 4);
        rest = tail;
        (r, pixels)
    })
}

#[test]
fn multiple_regions_keep_pixel_order_and_skip_padding() {
    let data: Vec<u8> = (0..32).collect();
    let a = Rect { x: 1, y: 0, w: 2, h: 2 };
    let b = Rect { x: 0, y: 1, w: 1, h: 1 };
    let frame = pack(&[a, b], &data, 16, true);
    assert_eq!(&frame[..3], &[7, 0, 2]);
    let expected: &[u8] = &[4, 5, 6, 255, 8, 9, 10, 255, 20, 21, 22, 255, 24, 25, 26, 255];
    assert_eq!(unpack(&frame).collect::<Vec<_>>(), vec![(a, expected), (b, &[16, 17, 18, 255])]);
    assert_eq!(frame.len(), 39);
    let line = Rect { x: 0, y: 1, w: 4, h: 1 };
    assert_eq!(&pack(&[line], &data, 16, false)[11..], &data[16..]);
    assert_eq!(&pack(&[a], &data, 16, false)[11..], &[4, 5, 6, 7, 8, 9, 10, 11, 20, 21, 22, 23, 24, 25, 26, 27]);
}
