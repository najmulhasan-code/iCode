import { useEffect, useState } from 'react';

/**
 * Takes files dropped anywhere on the page. Anything else that is dragged, such
 * as a link or words, is left to the browser, which puts it into the text. Gives
 * whether files are held over the page now.
 */
export function useDrop(take: (files: readonly File[]) => void): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const onOver = (event: DragEvent): void => {
      const files = event.dataTransfer?.types.includes('Files') === true;
      if (files) {
        // Without this the browser takes no drop here, and opens the file in place of the page.
        event.preventDefault();
      }
      setOver(files);
    };
    const onLeave = (event: DragEvent): void => {
      // Between two parts of the page there is a next one.
      if (event.relatedTarget === null) {
        setOver(false);
      }
    };
    const onDrop = (event: DragEvent): void => {
      setOver(false);
      if (event.dataTransfer?.types.includes('Files') === true) {
        event.preventDefault();
        take([...event.dataTransfer.files]);
      }
    };
    document.addEventListener('dragover', onOver);
    document.addEventListener('dragleave', onLeave);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('dragover', onOver);
      document.removeEventListener('dragleave', onLeave);
      document.removeEventListener('drop', onDrop);
    };
  }, [take]);
  return over;
}
