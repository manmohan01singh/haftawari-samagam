import React, { useState } from 'react';
import { Image, type ImageProps } from 'expo-image';
import { markVideoThumbnailHqBad } from '../../lib/thumbnailHq';

/**
 * Card thumbnail with the SW v146 fallback contract: when the
 * primary URL is the temporary HQ copy (R2) and it fails to load
 * (the object was deleted early, or the presigned URL died), the
 * image swaps to the permanent base thumbnail for that video —
 * a card can never sit on a broken image. The failure is also
 * reported to the HQ store (when hqVideoId is given) so later
 * mounts go straight to the base copy.
 *
 * With no fallbackUrl this renders exactly like the expo-image
 * <Image> it wraps — every pre-v146 surface is unchanged.
 */
export interface ThumbnailImageProps extends Omit<ImageProps, 'source'> {
  uri: string;
  fallbackUri?: string | null;
  /** DB video id the HQ copy belongs to (error reporting). */
  hqVideoId?: string | null;
}

export function ThumbnailImage({
  uri,
  fallbackUri,
  hqVideoId,
  onError,
  ...rest
}: ThumbnailImageProps) {
  // Derived-at-render: the failed URI is remembered, so a recycled
  // component receiving a DIFFERENT uri starts from the primary
  // again, and the same uri keeps the fallback.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const effective = failedUri === uri && fallbackUri ? fallbackUri : uri;
  return (
    <Image
      {...rest}
      source={{ uri: effective }}
      onError={(e) => {
        if (fallbackUri && uri !== fallbackUri && failedUri !== uri) {
          setFailedUri(uri);
          if (hqVideoId) markVideoThumbnailHqBad(hqVideoId);
        }
        onError?.(e);
      }}
    />
  );
}
