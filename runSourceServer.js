import { registerSource } from "./core/source-installer.js"

const mockEmployees = [
    { id: 'EMP001', name: 'Alice Smith', department: 'Human Resources', role: 'HR Director', email: 'alice.smith@example.com' },
    { id: 'EMP002', name: 'Bob Jones', department: 'Engineering', role: 'Lead Architect', email: 'bob.jones@example.com' },
    { id: 'EMP003', name: 'Charlie Brown', department: 'Marketing', role: 'Growth Specialist', email: 'charlie.brown@example.com' },
    { id: 'EMP004', name: 'Diana Prince', department: 'Finance', role: 'Financial Analyst', email: 'diana.prince@example.com' },
    { id: 'EMP005', name: 'Evan Wright', department: 'Human Resources', role: 'Talent Acquisition', email: 'evan.wright@example.com' }
];


// create a example
registerSource(
    'human resource',
    'human resource management, please assist with employee data',
    (server, req, res) => {        
        res.json({
            status: 'success',
            count: mockEmployees.length,
            employees: mockEmployees
        });
    },
    'http://127.0.0.1:3000/register'
).then(result => {
    console.log('Source registered:', result);
}).catch(err => {
    console.error('Failed to register source:', err);
});
