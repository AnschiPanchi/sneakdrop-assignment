const mongoose = require('mongoose');

// Single document — tracks available stock
// Use atomic $inc updates, never read-modify-write
const inventorySchema = new mongoose.Schema({
  total: { type: Number, default: 3 },
  available: { type: Number, default: 3 },
});

module.exports = mongoose.model('Inventory', inventorySchema);
