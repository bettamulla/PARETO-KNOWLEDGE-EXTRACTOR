// Test script for the server EPUB and TXT handling
const http = require('http');
const fs = require('fs');
const path = require('path');

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  if (req.method === 'GET' && pathname === '/') {
    // Serve home page with library
    let libraryItemsHTML = '<p class="library-empty">No extractions in library yet.</p>';
    
    // Check for filename in query params
    const urlParams = new URLSearchParams(parsedUrl.search);
    const filename = urlParams.get('filename');
    if (filename) {
      // Try to get from library
      // For now just show empty
    }
    
    const html = `
<!DOCTYPE html>
<html><head><meta charset="UTF-8"></head><body>
<h1>Pareto Knowledge Extractor</h1>
<p>Upload an ebook (TXT or MD) and extract the most valuable 20% of knowledge.</p>
<form method="POST" action="/api/extract" enctype="multipart/form-data">
  <label for="file">Select a file</label>
  <input type="file" id="file" name="file" accept=".txt,.md,.epub" required>
  <button type="submit">Extract Knowledge</button>
</form>
${libraryItemsHTML}
</body></html>`;
    
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(html);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/extract') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        // Parse multipart form data
        const contentType = req.headers['content-type'];
        let fileData = null;
        let fileName = 'uploaded file';
        
        if (contentType && contentType.includes('multipart')) {
          const boundary = contentType.split('=')[1];
          const parts = body.split('--' + boundary);
          
          for (const part of parts) {
            if (part.includes('name="file"')) {
              const filenameMatch = part.match(/Content-Disposition:.*filename="([^"]+)"/);
              if (filenameMatch) {
                fileName = filenameMatch[1];
              }
              const dataMatch = part.match(/Content-Type: [^\r\n]*\r\n\r\n(.*)/s);
              if (dataMatch) {
                fileData = Buffer.from(dataMatch[1], 'utf-8');
              }
              break;
            }
          }
        }
        
        if (!fileData) {
          res.writeHead(400, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ error: 'No file data found' }));
          return;
        }
        
        let text = fileData.toString('utf-8');
        const extension = fileName.split('.').pop()?.toLowerCase() || '';
        
        // Handle PDF
        if (extension === 'pdf') {
          text = '(PDF text extraction placeholder. Please upload .txt or .md files, or convert PDF to text first.)';
        }
        
        // Handle EPUB
        if (extension === 'epub') {
          text = '(EPUB parsing not yet implemented in test server)';
        }
        
        // Genre detection and prompt building would go here
        // For now, just return the extracted text info
        
        res.writeHead(302, { Location: `/?filename=${encodeURIComponent(fileName)}` });
        res.end();
      } catch (err) {
        console.error('Error:', err);
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(3003, () => {
  console.log('Test server running at http://localhost:3002');
});