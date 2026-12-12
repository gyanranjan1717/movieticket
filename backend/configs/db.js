import mongoose from 'mongoose';

const cached = globalThis._mongooseCache || (globalThis._mongooseCache = { conn: null, promise: null });

const connectDB = async () => {
    if (cached.conn && mongoose.connection.readyState === 1) {
        return cached.conn;
    }

    if (!cached.promise) {
        const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
        const connectionUri = /mongodb(?:\+srv)?:\/\/[^\/]+\/.+/.test(uri)
            ? uri
            : `${uri.replace(/\/$/, '')}/movieticket`;

        if (mongoose.connection.listenerCount('connected') === 0) {
            mongoose.connection.on('connected', () => console.log('Database connected'));
        }

        cached.promise = mongoose.connect(connectionUri, {
            bufferCommands: false,
        });
    }

    try {
        cached.conn = await cached.promise;
        return cached.conn;
    } catch (error) {
        cached.promise = null;
        console.error('Database connection error:', error.message);
        throw error;
    }
};

export default connectDB;