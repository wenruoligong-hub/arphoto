import io
from pathlib import Path

from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener

register_heif_opener()
Image.MAX_IMAGE_PIXELS = 60_000_000
SUPPORTED = ("JPEG", "PNG", "WEBP", "HEIF")


class InvalidImage(ValueError):
    pass


def check_image(path: Path):
    try:
        with Image.open(path, formats=SUPPORTED) as image:
            if image.width * image.height > Image.MAX_IMAGE_PIXELS or min(image.size) < 32:
                raise InvalidImage("图片边长至少 32 像素，且最多支持 6000 万像素。")
            image.verify()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError) as error:
        raise InvalidImage("无法读取图片。请选择有效的 JPEG、PNG、WebP 或 HEIC/HEIF。") from error


def to_srgb(image):
    """Upright sRGB copy without metadata: EXIF orientation, alpha on white, ICC profile converted."""
    profile = image.info.get("icc_profile")
    image = ImageOps.exif_transpose(image)
    if "A" in image.getbands() or "transparency" in image.info:
        with image.convert("RGBA") as rgba:
            background = Image.new("RGB", rgba.size, "white")
            background.paste(rgba, mask=rgba.getchannel("A"))
            image = background
    if profile:
        try:
            image = ImageCms.profileToProfile(
                image, io.BytesIO(profile), ImageCms.createProfile("sRGB"), outputMode="RGB"
            )
        except (ImageCms.PyCMSError, OSError):
            image = image.convert("RGB")
    return image.convert("RGB")


def prepare_image(source: Path, destination: Path, max_side=2400):
    with Image.open(source, formats=SUPPORTED) as image:
        exif = image.getexif()
        camera = exif.get_ifd(0x8769)
        focal_35 = camera.get(41989, exif.get(41989))
        focal_mm = camera.get(37386, exif.get(37386))
        image = to_srgb(image)
        image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
        size = image.size
        # No private EXIF or original filename is published in the asset.
        image.save(destination / "photo.jpg", quality=95, subsampling=0)
        image.thumbnail((640, 640), Image.Resampling.LANCZOS)
        image.save(destination / "thumbnail.webp", quality=86)
        return size, focal_35, focal_mm
