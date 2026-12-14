const { EPub } = require('epub');
const fs = require('fs');
const buf = fs.readFileSync('C:\\Users\\Raekw\\OneDrive\\Desktop\\epubs\\Iron John.epub');
const epub = new EPub(buf);
epub.parse().then(() => {
  console.log('EPUB parsed successfully');
  console.log('Spine contents:', JSON.stringify(epub.spine.contents.slice(0, 3)));
  console.log('Version:', epub.version);
  console.log('Metadata:', JSON.stringify(epub.metadata));
}).catch(err => {
  console.error('Error:', err.message);
});