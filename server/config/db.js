import mongoose from 'mongoose';

const connectDB = async () => {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error('MONGO_URI environment variable is missing');
  }

  try {
    const conn = await mongoose.connect(mongoUri);
    // Drop legacy unique index on transferlogs.sessionId so multiple batches can share one room
    const transferColl = conn.connection.collection('transferlogs');
    const indexes = await transferColl.indexes().catch(() => []);
    const legacyUniqueIdx = indexes.find(
      (idx) => idx.name === 'sessionId_1' && idx.unique === true
    );
    if (legacyUniqueIdx) {
      await transferColl.dropIndex('sessionId_1').catch(() => {});
    }
    console.log(`MongoDB connected: ${conn.connection.host}`);
  } catch (error) {
    console.error(`MongoDB connection error: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
