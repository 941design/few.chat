import { Image, type ImageProps } from '@chakra-ui/react';
import { catalogAvatarId } from '@/src/lib/avatar';

// Pixel widths of the shipped thumbnail and of the catalog original, as
// enforced by scripts/generate-avatar-thumbnails.mjs.
const THUMBNAIL_WIDTH = 144;
const ORIGINAL_WIDTH = 512;

type AvatarThumbnailProps = ImageProps & {
  src: string;
  // The rendered width in CSS terms, as for <img sizes>. The browser picks the
  // thumbnail where it is sharp enough for that width at the screen's pixel
  // density, and the original otherwise.
  sizes: string;
};

// Keep the original URL as src for unsupported browsers and non-catalog avatars.
export default function AvatarThumbnail({ src, sizes, ...props }: AvatarThumbnailProps) {
  const id = catalogAvatarId({ imageUrl: src });
  return (
    <Image
      {...props}
      key={src}
      ref={(image) => {
        // Also handle a failed request that completed before hydration.
        if (image?.complete && image.currentSrc && !image.naturalWidth) image.removeAttribute('srcset');
      }}
      srcSet={id ? `/avatar-thumbs/${id}.webp ${THUMBNAIL_WIDTH}w, ${src} ${ORIGINAL_WIDTH}w` : undefined}
      sizes={id ? sizes : undefined}
      src={src}
      onError={(event) => {
        // Fall back once if the thumbnail is unavailable during a deployment.
        event.currentTarget.removeAttribute('srcset');
      }}
    />
  );
}
