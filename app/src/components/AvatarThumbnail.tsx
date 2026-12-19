import { Image, type ImageProps } from '@chakra-ui/react';
import { catalogAvatarId } from '@/src/lib/avatar';

// Keep the original URL as src for unsupported browsers and non-catalog avatars.
// A single 1x candidate replaces src at every pixel density, including mobile.
export default function AvatarThumbnail({ src, ...props }: ImageProps & { src: string }) {
  const id = catalogAvatarId({ imageUrl: src });
  return (
    <Image
      {...props}
      key={src}
      ref={(image) => {
        // Also handle a failed request that completed before hydration.
        if (image?.complete && image.currentSrc && !image.naturalWidth) image.removeAttribute('srcset');
      }}
      srcSet={id ? `/avatar-thumbs/${id}.webp 1x` : undefined}
      src={src}
      onError={(event) => {
        // Fall back once if the thumbnail is unavailable during a deployment.
        event.currentTarget.removeAttribute('srcset');
      }}
    />
  );
}
