import { useCallback, useMemo, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';

import { layout } from '../theme';

/**
 * Old-browser-safe aspect-box sizing — the TV thumbnails/player fault
 * (SW v104, 30 Nov 2026).
 *
 * Every 16:9 media box in the app (player stages, card thumbnails)
 * historically got its height from the RN `aspectRatio` style, which
 * React Native Web compiles to the CSS `aspect-ratio` property. That
 * property only exists in Chrome 88+; the user's TV browser (LG
 * webOS, ~Chrome 53–87) ignores it, so any box whose children are
 * absolutely filled collapsed to height 0 — the session player was
 * invisible and Home card thumbnails never painted, while everything
 * with explicit pixel heights (avatars, the v103 mini box) rendered
 * fine. The phone was never affected.
 *
 * This hook measures the box's own width through onLayout (a layout
 * primitive every engine supports) and returns the matching explicit
 * height. Surfaces keep `aspectRatio` in their base style — on modern
 * browsers the measured height equals the aspect-ratio height exactly,
 * so rendering is unchanged — and apply `heightStyle` on top; on the
 * TV the explicit height lands with the first layout pass and the box
 * takes its proper size.
 */
export function useAspectHeight(ratio: number = layout.thumbnailAspectRatio) {
  const [height, setHeight] = useState<number | undefined>(undefined);
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const w = e.nativeEvent.layout.width;
      if (w > 0) {
        const h = w / ratio;
        setHeight((prev) =>
          prev !== undefined && Math.abs(prev - h) < 1 ? prev : h,
        );
      }
    },
    [ratio],
  );
  // Memoised so callers can safely put the result in hook dependency
  // arrays: identity changes only when the measured height does. The
  // style is a bare {height} object so it is assignable to both
  // ViewStyle and ImageStyle style props.
  return useMemo(() => {
    const heightStyle: { height: number } | null =
      height !== undefined ? { height } : null;
    return { onLayout, height, heightStyle };
  }, [onLayout, height]);
}
