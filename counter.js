fetch('https://inbox.228zine.com/count?p=bgr')
  .then(r=>r.json())
  .then(d=>{document.getElementById('hitcount').textContent=String(d.count).padStart(6,'0')})
  .catch(()=>{});
