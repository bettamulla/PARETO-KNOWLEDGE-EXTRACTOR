const { EPub } = require('epub');
const fs = require('fs');

const buf = fs.readFileSync('C:\\Users\\Raekw\\OneDrive\\Desktop\\epubs\\Iron John.epub');
const epub = new EPub(buf);

epub.parse().then(() => {
  console.log('EPUB parsed successfully');
  console.log('Spine contents:');
  epub.spine.contents.forEach((item, i) => {
    console.log(`  ${i+1}. ${item.href} (id: ${item.id})`);
  });
  
  // Get first few chapters
  const promises = [];
  epub.spine.contents.slice(0, 3).forEach((item, i) => {
    promises.push(epub.getChapter(item.href).then(chapter => {
      console.log(`\nChapter ${i+1} (${item.href}):`);
      console.log(`  Length: ${chapter.length} chars`);
      console.log(`  First 150 chars: ${chapter.substring(0, 150).replace(/\n/g, ' ')}`);
    }).catch(e => {
      console.log(`\nChapter ${i+1} (${item.href}): ERROR - ${e.message}`);
    }));
  });
  
  Promise.all(promises).then(() => {
    console.log('\nDone testing chapter extraction');
  });
}).catch(err => {
  console.error('EPUB parse error:', err.message);
});