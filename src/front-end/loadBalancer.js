// Round-robin load balancer for the replicas of a service
// every request goes to the next replica in the list

const axios = require('axios');

// errors that mean the request never reached the replica, so it's safe to send it again
const NOT_REACHED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'];

class LoadBalancer {
    // urls is one address or a few separated by commas
    constructor(name, urls) {
        this.name = name;
        this.urls = urls.split(',').map((url) => url.trim()).filter((url) => url != '');
        this.next = 0;
    }

    // send the request to the replica whose turn it is,
    // if it doesn't respond try the other ones
    async send(method, path) {
        const first = this.next;
        this.next = (this.next + 1) % this.urls.length;
        const timeout = method == 'get' ? 5000 : 10000;
        let lastError;

        for (let i = 0; i < this.urls.length; i++) {
            const url = this.urls[(first + i) % this.urls.length];
            console.log(this.name + ' request ' + path + ' -> ' + url);
            try {
                return await axios({ method: method, url: url + path, timeout: timeout });
            } catch (err) {
                // an error reply from the replica is still a reply
                if (err.response) throw err;
                // a purchase may be done already, send it again only if it never arrived
                if (method != 'get' && !NOT_REACHED.includes(err.code)) throw err;
                console.log(url + ' is not responding: ' + err.message);
                lastError = err;
            }
        }
        throw lastError;
    }
}

module.exports = LoadBalancer;
