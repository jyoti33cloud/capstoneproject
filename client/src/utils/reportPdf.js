import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';

// A4 in millimetres.
const PAGE = { width: 210, height: 297, margin: 10 };
const CONTENT = { width: PAGE.width - 2 * PAGE.margin, height: PAGE.height - 2 * PAGE.margin };
const LAYOUT_WIDTH = 1100; // Pixels, so the PDF looks the same from any screen size.

// Headings and table headers stay on the same page as what follows them.
const SPACE_AFTER_HEADING = 60;

// Parts that must not be split between two pages, as [top, bottom] in pixels.
function findBlocks(content) {
  const origin = content.getBoundingClientRect().top;
  return [...content.querySelectorAll('tr, h2, h3, p, [data-keep-together]')].map((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    const isHeading = element.matches('h2, h3, thead tr');
    return [top - origin, bottom - origin + (isHeading ? SPACE_AFTER_HEADING : 0)];
  });
}

// Splits the height into pages, moving each break up to the top of any block it would cut.
function findPages(height, pageHeight, blocks) {
  const pages = [];
  let start = 0;
  while (height - start > 1) {
    let end = Math.min(start + pageHeight, height);
    if (end < height) {
      let cut;
      while ((cut = blocks.find(([top, bottom]) => top > start && top < end && bottom > end))) end = cut[0];
    }
    pages.push({ start, height: end - start });
    start = end;
  }
  return pages;
}

export async function exportReportToPdf(element, fileName) {
  // A copy outside the visible page, wide enough that no table column is hidden.
  const content = element.cloneNode(true);
  content.removeAttribute('id');
  Object.assign(content.style, { position: 'absolute', left: '-10000px', top: '0', width: `${LAYOUT_WIDTH}px` });
  document.body.appendChild(content);

  try {
    const hidden = [...content.querySelectorAll('.overflow-x-auto')].map((box) => box.scrollWidth - box.clientWidth);
    const width = LAYOUT_WIDTH + Math.max(0, ...hidden);
    content.style.width = `${width}px`;

    const scale = CONTENT.width / width; // Millimetres per pixel.
    const pages = findPages(content.offsetHeight, CONTENT.height / scale, findBlocks(content));
    const pdf = new jsPDF('p', 'mm', 'a4');
    pdf.setFontSize(8);

    // Each page is drawn separately: browsers cannot draw one very tall image.
    for (const [index, page] of pages.entries()) {
      if (index) pdf.addPage();
      const canvas = await html2canvas(content, { y: page.start, height: page.height, scale: 2, logging: false });
      pdf.addImage(canvas, 'PNG', PAGE.margin, PAGE.margin, CONTENT.width, page.height * scale, undefined, 'FAST');
      pdf.text(`Page ${index + 1} of ${pages.length}`, PAGE.width / 2, PAGE.height - 4, { align: 'center' });
    }
    pdf.save(fileName);
  } finally {
    content.remove();
  }
}
