import { Dialog } from "radix-ui";
import { formatBytes } from "@chathouse/shared";
import { CloseIcon, DownloadIcon } from "../icons";

export interface ImageLightboxProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  url: string;
  filename: string;
  sizeBytes?: number;
  isDownloading?: boolean;
  onDownload?: () => void;
}

export function ImageLightbox({
  open,
  onOpenChange,
  url,
  filename,
  sizeBytes,
  isDownloading = false,
  onDownload,
}: ImageLightboxProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay data-ch-lightbox-overlay="" />
        <Dialog.Content
          data-ch-lightbox-content=""
          aria-describedby={undefined}
        >
          <div data-ch-lightbox-header="">
            <div data-ch-lightbox-meta="">
              <Dialog.Title data-ch-lightbox-title="">{filename}</Dialog.Title>
              {sizeBytes !== undefined && sizeBytes > 0 ? (
                <span data-ch-lightbox-size="">{formatBytes(sizeBytes)}</span>
              ) : null}
            </div>
            <div data-ch-lightbox-actions="">
              {onDownload ? (
                <button
                  type="button"
                  data-ch-lightbox-btn=""
                  disabled={isDownloading}
                  onClick={onDownload}
                >
                  <DownloadIcon size={14} />
                  <span>{isDownloading ? "Downloading..." : "Download"}</span>
                </button>
              ) : null}
              <Dialog.Close asChild>
                <button
                  type="button"
                  data-ch-lightbox-close=""
                  aria-label="Close image preview"
                >
                  <CloseIcon size={16} />
                </button>
              </Dialog.Close>
            </div>
          </div>
          <div
            data-ch-lightbox-stage=""
            onClick={(e) => {
              if (e.target === e.currentTarget) onOpenChange(false);
            }}
          >
            <img src={url} alt={filename} data-ch-lightbox-img="" />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
