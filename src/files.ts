/**
 * Splits a pile of picked or dropped files into slides: each single-file slide on its own,
 * the DICOM instances of one slide together.
 *
 * DICOM instances are grouped by folder (`webkitRelativePath`, set when a folder is
 * picked or dropped), which is how scanners and PACS exports lay them out. Loose .dcm
 * files with no folder are taken as one slide. Files that are not slides (.txt, .xml,
 * .DS_Store…) are left out.
 */
export function groupSlideFiles<T extends Blob & { name: string; webkitRelativePath?: string }>(files: Iterable<T> | ArrayLike<T>): T[][] {
  const groups: T[][] = [];
  const dicom = new Map<string, T[]>();
  for (const file of Array.from(files)) {
    const name = file.name.toLowerCase();
    if (name.startsWith('.') || /\.(txt|xml|json|ini|csv|md|html?|pdf|db|log)$/.test(name)) continue;
    // DICOM files often have no extension at all (PACS exports): treat those as DICOM too.
    if (name.endsWith('.dcm') || !name.includes('.')) {
      const path = file.webkitRelativePath ?? '';
      const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      let group = dicom.get(folder);
      if (!group) {
        group = [];
        dicom.set(folder, group);
        groups.push(group);
      }
      group.push(file);
    } else {
      groups.push([file]);
    }
  }
  return groups;
}
